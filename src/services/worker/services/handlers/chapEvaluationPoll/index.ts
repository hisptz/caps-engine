import {
  StepPermanentError,
  StepWaitingError,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import {
  getJobDatabaseResult,
  getJobDescription,
  getJobStatus,
} from "@/services/worker/utils/chap.ts";
import {
  CHAP_SUCCESS_STATUS,
  CHAP_TERMINAL_FAILURE_STATUSES,
} from "@/services/worker/services/handlers/predictionPoll/index.ts";
import { chapEvaluationPollConfigSchema } from "./schemas/config.ts";

type EvaluationJob = { configuredModelId: number; jobId: string };

type Input = {
  datasetId?: number;
  specificationId?: number;
  jobs?: EvaluationJob[];
};

/** Carried between checks: the last status of each job, by job id. */
type WaitState = { statuses?: Record<string, string>; checks?: number };

export type ChapEvaluationPollOutput = {
  datasetId: number | null;
  specificationId: number | null;
  /** Evaluations CHAP stored; a prediction setup is created from one of these backtests */
  backtests: Array<{ configuredModelId: number; jobId: string; backtestId: number }>;
  failed: Array<{
    configuredModelId: number;
    jobId: string;
    status: string;
    detail: string | null;
  }>;
  succeededCount: number;
  failedCount: number;
};

function isFinished(status: string | undefined): boolean {
  return (
    status !== undefined &&
    (status === CHAP_SUCCESS_STATUS || CHAP_TERMINAL_FAILURE_STATUSES.has(status))
  );
}

/** Reads the status of every job not finished yet; a job CHAP can't answer for keeps its last one. */
export async function checkStatuses(
  jobs: EvaluationJob[],
  previous: Record<string, string>
): Promise<Record<string, string>> {
  const statuses = { ...previous };
  await Promise.all(
    jobs
      .filter(({ jobId }) => !isFinished(statuses[jobId]))
      .map(async ({ jobId }) => {
        try {
          statuses[jobId] = await getJobStatus(jobId);
        } catch {
          // CHAP briefly unreachable: keep waiting within the deadline.
        }
      })
  );
  return statuses;
}

/**
 * Handler: chap-evaluation-poll
 *
 * Waits for every job a chap-evaluation-create step started, checking their status every
 * `polling.intervalSeconds` (StepWaitingError between checks, so nothing is held). When all
 * have finished it reads each stored backtest's id. A model failing doesn't fail the step:
 * it succeeds when at least one model was evaluated and lists the failures; it fails only
 * when every model failed, or when jobs are still running after `polling.timeoutHours`.
 *
 * Expected input: ChapEvaluationCreateOutput ({ datasetId, specificationId, jobs })
 * Output: ChapEvaluationPollOutput
 */
export const chapEvaluationPoll: StepHandler = {
  async execute(ctx) {
    const input = (ctx.input ?? {}) as Input;
    const jobs = input.jobs ?? [];
    if (jobs.length === 0) {
      throw new StepPermanentError(
        "chap-evaluation-poll needs { jobs } from a chap-evaluation-create step before it"
      );
    }
    const { polling } = chapEvaluationPollConfigSchema.parse(ctx.handlerConfig ?? {});
    const state = (ctx.waitState ?? {}) as WaitState;
    const checks = (state.checks ?? 0) + 1;
    const since = ctx.stepExecution.startedAt ?? new Date();
    const waitedMs = Date.now() - since.getTime();

    if (!ctx.waitState) {
      await ctx.log("INFO", `Waiting for ${jobs.length} CHAP evaluation jobs`, {
        specificationId: input.specificationId,
        intervalSeconds: polling.intervalSeconds,
        timeoutHours: polling.timeoutHours,
      });
    }

    const statuses = await checkStatuses(jobs, state.statuses ?? {});
    const newlyFinished = jobs.filter(
      ({ jobId }) => isFinished(statuses[jobId]) && !isFinished(state.statuses?.[jobId])
    );
    for (const { jobId, configuredModelId } of newlyFinished) {
      await ctx.log("INFO", "CHAP evaluation job finished", {
        jobId,
        configuredModelId,
        status: statuses[jobId],
      });
    }

    const running = jobs.filter(({ jobId }) => !isFinished(statuses[jobId]));
    if (running.length > 0) {
      if (waitedMs >= polling.timeoutHours * 3_600_000) {
        const error = new StepPermanentError(
          `${running.length} of ${jobs.length} CHAP evaluation jobs are still running after ` +
            `${polling.timeoutHours} h (${running.map(({ jobId }) => jobId).join(", ")}). ` +
            `Check the CHAP worker and model services, or raise polling.timeoutHours.`
        );
        const task = await ctx.tasks.startTask("wait-for-evaluations", { checks, statuses });
        await task.fail(error);
        throw error;
      }
      throw new StepWaitingError(
        `${jobs.length - running.length} of ${jobs.length} evaluations finished`,
        {
          retryAfterMs: polling.intervalSeconds * 1000,
          state: { statuses, checks } satisfies WaitState,
        }
      );
    }

    const task = await ctx.tasks.startTask("wait-for-evaluations", { checks, statuses });
    const output: ChapEvaluationPollOutput = {
      datasetId: input.datasetId ?? null,
      specificationId: input.specificationId ?? null,
      backtests: [],
      failed: [],
      succeededCount: 0,
      failedCount: 0,
    };
    for (const job of jobs) {
      const status = statuses[job.jobId]!;
      if (status === CHAP_SUCCESS_STATUS) {
        try {
          const backtestId = await getJobDatabaseResult(job.jobId);
          output.backtests.push({ ...job, backtestId });
          continue;
        } catch (err) {
          output.failed.push({
            ...job,
            status,
            detail: `Succeeded, but its backtest id could not be read: ${String(err)}`,
          });
          continue;
        }
      }
      const description = await getJobDescription(job.jobId).catch(() => null);
      output.failed.push({ ...job, status, detail: description?.result ?? null });
    }
    output.succeededCount = output.backtests.length;
    output.failedCount = output.failed.length;

    if (output.succeededCount === 0) {
      const error = new StepPermanentError(
        `All ${jobs.length} CHAP evaluations failed: ` +
          output.failed
            .map(
              ({ configuredModelId, status, detail }) =>
                `model ${configuredModelId} ${status}${detail ? ` (${detail})` : ""}`
            )
            .join("; ")
      );
      await task.fail(error);
      throw error;
    }

    await task.succeed(output);
    if (output.failedCount > 0) {
      await ctx.log("WARN", `${output.failedCount} of ${jobs.length} evaluations failed`, {
        failed: output.failed,
      });
    }
    await ctx.log("INFO", `${output.succeededCount} evaluations are ready in CHAP`, {
      specificationId: output.specificationId,
      backtests: output.backtests,
    });
    return output;
  },
};
