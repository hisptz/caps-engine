import {
  StepWaitingError,
  type StepContext,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import {
  getClimateJob,
  planClimateDatasetSync,
  startClimateDatasetSync,
  TERMINAL_CLIMATE_JOB_STATUSES,
  WORKING_SYNC_ACTIONS,
  type ClimateJobStatus,
  type ClimateSyncAction,
  type ClimateSyncPlan,
} from "@/shared/clients/climateSync.ts";
import { openGeoServiceSyncConfigSchema, type OpenGeoServiceSyncConfig } from "./schemas/config.ts";

export type DatasetSyncOutcome = {
  datasetId: string;
  outcome: "up-to-date" | "synced" | "failed";
  action?: ClimateSyncAction;
  message: string;
  /** Last period the dataset covered before this step ran. */
  coveredUntil?: string | null;
  /** Period the sync brought the dataset up to, when it downloaded anything. */
  syncedUntil?: string | null;
  jobId?: string;
};

export type OpenGeoServiceSyncOutput = {
  datasets: DatasetSyncOutcome[];
  synced: number;
  upToDate: number;
  failed: number;
};

/** A dataset whose sync job is queued in the Open Geo Service and not finished yet. */
type PendingSync = {
  jobId: string;
  action: ClimateSyncAction;
  message: string;
  reason: string;
  coveredUntil: string | null;
  syncedUntil: string | null;
  lastStatus?: ClimateJobStatus;
  statusErrors?: number;
};

/** Carried between checks of the same attempt (see StepWaitingError). */
type WaitState = {
  done: DatasetSyncOutcome[];
  pending: Record<string, PendingSync>;
  checks: number;
};

/**
 * Handler: open-climate-service-sync
 *
 * Brings Open Geo Service datasets up to date before a pipeline reads them, replacing the
 * manual monthly sync. Each dataset is its own task and runs alongside the others:
 *
 *   1. Ask the planner what a sync would do. Nothing to download → done, no job started.
 *   2. Otherwise queue the sync, then check its job every `polling.pollIntervalMs` until it
 *      finishes. Between checks nothing is held (StepWaitingError), so a long sync neither
 *      blocks the worker nor outlasts a broker delivery. A dataset's task is recorded once
 *      its job has finished. `maxAttempts × pollIntervalMs` caps the wait, from the step's start.
 *
 * A failed dataset fails the step unless `onFailure` is "continue", in which case later steps
 * run on the data already there.
 */
export const openGeoServiceSync: StepHandler = {
  async execute(ctx) {
    const parsed = openGeoServiceSyncConfigSchema.safeParse(ctx.handlerConfig);
    if (!parsed.success) {
      throw new Error(`Invalid open-climate-service-sync handlerConfig: ${parsed.error.message}`);
    }
    const config = parsed.data;
    const state = ctx.waitState as WaitState | undefined;

    let done: DatasetSyncOutcome[];
    let pending: Record<string, PendingSync>;
    if (!state) {
      await ctx.log("INFO", "Syncing climate datasets", {
        datasetIds: config.datasetIds,
        end: config.end ?? "latest",
        onFailure: config.onFailure,
      });
      ({ done, pending } = await startSyncs(ctx, config));
    } else {
      done = [...state.done];
      pending = await checkSyncs(ctx, state.pending, done);
    }

    const { pollIntervalMs, maxAttempts } = config.polling;
    const limitMs = maxAttempts * pollIntervalMs;
    const since = ctx.stepExecution.startedAt ?? new Date();
    if (Object.keys(pending).length > 0 && Date.now() - since.getTime() >= limitMs) {
      for (const [datasetId, sync] of Object.entries(pending)) {
        done.push(
          await finishSync(
            ctx,
            datasetId,
            sync,
            new Error(
              `Sync job ${sync.jobId} for "${datasetId}" did not finish within ` +
                `${limitMs / 60_000} minutes (last status "${sync.lastStatus ?? "unknown"}"). ` +
                `It keeps running in the Open Geo Service; retry this step once it has finished.`
            )
          )
        );
      }
      pending = {};
    }

    const waitingFor = Object.keys(pending);
    if (waitingFor.length > 0) {
      throw new StepWaitingError(`Waiting for sync jobs: ${waitingFor.join(", ")}`, {
        retryAfterMs: pollIntervalMs,
        state: { done, pending, checks: (state?.checks ?? 0) + 1 } satisfies WaitState,
      });
    }

    return summarize(ctx, config, done);
  },
};

async function startSyncs(
  ctx: StepContext,
  config: OpenGeoServiceSyncConfig
): Promise<{ done: DatasetSyncOutcome[]; pending: Record<string, PendingSync> }> {
  const settled = await Promise.allSettled(
    config.datasetIds.map((datasetId) => startDataset(ctx, datasetId, config))
  );
  const done: DatasetSyncOutcome[] = [];
  const pending: Record<string, PendingSync> = {};
  settled.forEach((result, index) => {
    const datasetId = config.datasetIds[index]!;
    if (result.status === "rejected") {
      done.push({
        datasetId,
        outcome: "failed",
        message: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    } else if ("outcome" in result.value) {
      done.push(result.value);
    } else {
      pending[datasetId] = result.value;
    }
  });
  return { done, pending };
}

/** Plans one dataset: finishes it when no job is needed, otherwise queues its sync job. */
async function startDataset(
  ctx: StepContext,
  datasetId: string,
  config: OpenGeoServiceSyncConfig
): Promise<DatasetSyncOutcome | PendingSync> {
  let plan: ClimateSyncPlan;
  try {
    plan = await planClimateDatasetSync(datasetId, config.end);
  } catch (err) {
    const task = await ctx.tasks.startTask(`sync:${datasetId}`, {
      datasetId,
      end: config.end ?? null,
    });
    const error = err instanceof Error ? err : new Error(String(err));
    await task.fail(error);
    throw error;
  }

  if (WORKING_SYNC_ACTIONS.has(plan.action)) {
    let started: Awaited<ReturnType<typeof startClimateDatasetSync>>;
    try {
      started = await startClimateDatasetSync(datasetId, config.end);
    } catch (err) {
      const task = await openTask(ctx, datasetId, config, plan);
      const error = err instanceof Error ? err : new Error(String(err));
      await task.fail(error);
      throw error;
    }
    if (started.kind !== "completed") {
      await ctx.log("INFO", "Sync job queued", { datasetId, jobId: started.jobId });
      return {
        jobId: started.jobId,
        action: plan.action,
        message: plan.message,
        reason: plan.reason,
        coveredUntil: plan.current_end ?? null,
        syncedUntil: plan.target_end ?? null,
      };
    }
    const task = await openTask(ctx, datasetId, config, plan);
    const outcome: DatasetSyncOutcome = {
      datasetId,
      outcome: "synced",
      action: plan.action,
      message: started.message ?? plan.message,
      coveredUntil: plan.current_end ?? null,
      syncedUntil: plan.target_end ?? null,
    };
    await task.succeed(outcome);
    return outcome;
  }

  const task = await openTask(ctx, datasetId, config, plan);
  if (plan.action === "not_syncable") {
    await task.log("WARN", "Dataset cannot be synced; using it as it is", { reason: plan.reason });
  }
  const outcome: DatasetSyncOutcome = {
    datasetId,
    outcome: "up-to-date",
    action: plan.action,
    message: plan.message,
    coveredUntil: plan.current_end ?? null,
  };
  await task.succeed(outcome);
  return outcome;
}

async function openTask(
  ctx: StepContext,
  datasetId: string,
  config: OpenGeoServiceSyncConfig,
  plan: ClimateSyncPlan
) {
  const task = await ctx.tasks.startTask(`sync:${datasetId}`, {
    datasetId,
    end: config.end ?? null,
  });
  await task.log("INFO", "Sync plan", {
    action: plan.action,
    reason: plan.reason,
    message: plan.message,
    currentEnd: plan.current_end ?? null,
    targetEnd: plan.target_end ?? null,
  });
  return task;
}

/** Checks each queued job once; finished ones move to `done`, the rest stay pending. */
async function checkSyncs(
  ctx: StepContext,
  pending: Record<string, PendingSync>,
  done: DatasetSyncOutcome[]
): Promise<Record<string, PendingSync>> {
  const stillPending: Record<string, PendingSync> = {};
  for (const [datasetId, sync] of Object.entries(pending)) {
    let job;
    try {
      job = await getClimateJob(sync.jobId);
    } catch (err) {
      // Open Geo Service briefly unreachable: keep waiting within the limit, and say so once.
      if (!sync.statusErrors) {
        await ctx.log("WARN", "Could not fetch sync job status, will retry", {
          datasetId,
          jobId: sync.jobId,
          error: String(err),
        });
      }
      stillPending[datasetId] = { ...sync, statusErrors: (sync.statusErrors ?? 0) + 1 };
      continue;
    }

    if (job.status !== sync.lastStatus) {
      await ctx.log("INFO", "Sync job status update", {
        datasetId,
        jobId: sync.jobId,
        status: job.status,
      });
    }
    const current = { ...sync, lastStatus: job.status, statusErrors: 0 };
    if (!TERMINAL_CLIMATE_JOB_STATUSES.has(job.status)) {
      stillPending[datasetId] = current;
    } else if (job.status === "successful") {
      done.push(await finishSync(ctx, datasetId, current));
    } else {
      const detail = job.error?.message ? `: ${job.error.message}` : "";
      done.push(
        await finishSync(
          ctx,
          datasetId,
          current,
          new Error(`Sync job ${sync.jobId} for "${datasetId}" ended as ${job.status}${detail}`)
        )
      );
    }
  }
  return stillPending;
}

/** Records a queued dataset's task now that its job is over (or given up on). */
async function finishSync(
  ctx: StepContext,
  datasetId: string,
  sync: PendingSync,
  error?: Error
): Promise<DatasetSyncOutcome> {
  const task = await ctx.tasks.startTask(`sync:${datasetId}`, { datasetId, jobId: sync.jobId });
  await task.log("INFO", "Sync plan", {
    action: sync.action,
    reason: sync.reason,
    message: sync.message,
    currentEnd: sync.coveredUntil,
    targetEnd: sync.syncedUntil,
  });
  await task.log("INFO", "Sync job queued", { jobId: sync.jobId });
  if (error) {
    await task.fail(error);
    return { datasetId, outcome: "failed", message: error.message, jobId: sync.jobId };
  }
  const outcome: DatasetSyncOutcome = {
    datasetId,
    outcome: "synced",
    action: sync.action,
    message: sync.message,
    coveredUntil: sync.coveredUntil,
    syncedUntil: sync.syncedUntil,
    jobId: sync.jobId,
  };
  await task.succeed(outcome);
  return outcome;
}

async function summarize(
  ctx: StepContext,
  config: OpenGeoServiceSyncConfig,
  done: DatasetSyncOutcome[]
): Promise<OpenGeoServiceSyncOutput> {
  const byId = new Map(done.map((d) => [d.datasetId, d]));
  const datasets = config.datasetIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));

  const output: OpenGeoServiceSyncOutput = {
    datasets,
    synced: datasets.filter((d) => d.outcome === "synced").length,
    upToDate: datasets.filter((d) => d.outcome === "up-to-date").length,
    failed: datasets.filter((d) => d.outcome === "failed").length,
  };

  if (output.failed > 0) {
    const failures = datasets
      .filter((d) => d.outcome === "failed")
      .map((d) => `${d.datasetId}: ${d.message}`)
      .join("; ");
    if (config.onFailure === "fail") {
      throw new Error(
        `${output.failed} of ${datasets.length} climate dataset(s) failed to sync — ${failures}`
      );
    }
    await ctx.log(
      "WARN",
      "Some climate datasets failed to sync; continuing with the data already available",
      { failures }
    );
  }

  await ctx.log("INFO", "Open Geo Service sync finished", {
    synced: output.synced,
    upToDate: output.upToDate,
    failed: output.failed,
  });
  return output;
}
