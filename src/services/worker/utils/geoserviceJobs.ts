import { z } from "zod";
import {
  StepPermanentError,
  StepWaitingError,
  type StepContext,
} from "@/services/worker/types/service.ts";
import {
  getClimateJob,
  TERMINAL_CLIMATE_JOB_STATUSES,
  type ClimateJobRecord,
  type ClimateJobStatus,
} from "@/shared/clients/climateSync.ts";

// ============================================================
// Steps that start Open Geo Service jobs and wait for all of them. Between checks nothing is
// held (StepWaitingError), so a download that takes hours does not block the worker.
// ============================================================

/** By default checks every 30 seconds for up to 12 hours: a first ingestion covers years. */
export const geoserviceJobPollingSchema = z
  .object({
    pollIntervalMs: z.number().int().min(1_000).default(30_000),
    maxAttempts: z.number().int().min(1).default(1_440),
  })
  .default({ pollIntervalMs: 30_000, maxAttempts: 1_440 });

export type GeoserviceJobPolling = z.infer<typeof geoserviceJobPollingSchema>;

/** Something one job does, e.g. ingesting a dataset; `key` names its task. */
export type GeoserviceJob = {
  key: string;
  input: Record<string, unknown>;
  start: () => Promise<string>;
};

export type GeoserviceJobResult = { key: string; jobId?: string; error?: string };

type PendingJob = { jobId: string; lastStatus?: ClimateJobStatus; statusErrors?: number };

type WaitState = {
  done: GeoserviceJobResult[];
  pending: Record<string, PendingJob>;
};

type JobRun = {
  ctx: StepContext;
  /** Prefix of the task names, e.g. "ingest" */
  verb: string;
  /** Called only on the step's first pass, before anything is started */
  plan: () => Promise<GeoserviceJob[]>;
  polling: GeoserviceJobPolling;
};

/**
 * Starts the planned jobs, then waits until each is over. Every job gets its own task. Throws
 * once all are over if any failed, so one failure does not hide another.
 */
export async function runGeoserviceJobs(run: JobRun): Promise<GeoserviceJobResult[]> {
  const { ctx, verb, polling } = run;
  const state = ctx.waitState as WaitState | undefined;
  const { done, pending } = state
    ? await checkJobs(run, state)
    : await startJobs(run, await run.plan());

  const waitingFor = Object.keys(pending);
  if (waitingFor.length > 0) {
    const limitMs = polling.maxAttempts * polling.pollIntervalMs;
    const since = ctx.stepExecution.startedAt ?? new Date();
    if (Date.now() - since.getTime() < limitMs) {
      throw new StepWaitingError(
        `Waiting for Open Geo Service to ${verb} ${waitingFor.join(", ")}`,
        {
          retryAfterMs: polling.pollIntervalMs,
          state: { done, pending } satisfies WaitState,
        }
      );
    }
    for (const [key, job] of Object.entries(pending)) {
      done.push(
        await finishJob(
          run,
          key,
          job,
          `Job ${job.jobId} did not finish within ${limitMs / 60_000} minutes ` +
            `(last status "${job.lastStatus ?? "unknown"}"). It keeps running in Open Geo ` +
            `Service; retry this step once it has finished.`
        )
      );
    }
  }

  const failed = done.filter((result) => result.error);
  if (failed.length > 0) {
    throw new Error(
      `Open Geo Service could not ${verb} ${failed.length} of ${done.length}: ` +
        failed.map(({ key, error }) => `${key}: ${error}`).join("; ")
    );
  }
  return done;
}

async function startJobs({ ctx, verb }: JobRun, jobs: GeoserviceJob[]): Promise<WaitState> {
  const pending: Record<string, PendingJob> = {};
  for (const { key, input, start } of jobs) {
    try {
      const jobId = await start();
      pending[key] = { jobId };
      await ctx.log("INFO", "Open Geo Service job queued", { [verb]: key, jobId, ...input });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const task = await ctx.tasks.startTask(`${verb}:${key}`, input);
      await task.fail(error);
      // Jobs already queued carry on in Open Geo Service, and a later attempt finds their work
      throw error;
    }
  }
  return { done: [], pending };
}

/** Checks each job once; the ones that are over move to `done`. */
async function checkJobs(run: JobRun, state: WaitState): Promise<WaitState> {
  const { ctx, verb } = run;
  const done = [...state.done];
  const pending: Record<string, PendingJob> = {};
  for (const [key, job] of Object.entries(state.pending)) {
    let record: ClimateJobRecord;
    try {
      record = await getClimateJob(job.jobId);
    } catch (err) {
      // Open Geo Service briefly unreachable: keep waiting within the limit, and say so once
      if (!job.statusErrors) {
        await ctx.log("WARN", "Could not check an Open Geo Service job, will retry", {
          [verb]: key,
          jobId: job.jobId,
          error: String(err),
        });
      }
      pending[key] = { ...job, statusErrors: (job.statusErrors ?? 0) + 1 };
      continue;
    }
    if (record.status !== job.lastStatus) {
      await ctx.log("INFO", "Open Geo Service job status", {
        [verb]: key,
        jobId: job.jobId,
        status: record.status,
      });
    }
    if (!TERMINAL_CLIMATE_JOB_STATUSES.has(record.status)) {
      pending[key] = { jobId: job.jobId, lastStatus: record.status };
    } else if (record.status === "successful") {
      done.push(await finishJob(run, key, job));
    } else {
      const reason = record.error?.message ?? "no reason given";
      done.push(await finishJob(run, key, job, `Job ${job.jobId} ${record.status}: ${reason}`));
    }
  }
  return { done, pending };
}

async function finishJob(
  { ctx, verb }: JobRun,
  key: string,
  { jobId }: PendingJob,
  error?: string
): Promise<GeoserviceJobResult> {
  const task = await ctx.tasks.startTask(`${verb}:${key}`, { jobId });
  if (error) {
    await task.fail(new Error(error));
    return { key, jobId, error };
  }
  await task.succeed({ jobId });
  return { key, jobId };
}

/** The period type of each dataset, refusing the ones that have no days, weeks or months. */
export function requirePeriodType(datasetId: string, periodType: string | null | undefined) {
  if (periodType === "daily" || periodType === "weekly" || periodType === "monthly") {
    return periodType;
  }
  throw new StepPermanentError(
    `Dataset "${datasetId}" has ${periodType || "no"} periods; only daily, weekly and monthly ones can be read`
  );
}
