import {
  ConnectorTriggerOn,
  MergeTriggerRule,
  MergeWaitFor,
  PipelineExecutionStatus,
} from "@db/client";
import { QUEUES } from "@/services/worker/constants/monitor.ts";
import { enqueueOutboxMessage, type OutboxTx } from "@/shared/pipeline/outbox.ts";
import { STEP_OUTPUTS_KEY } from "@/shared/pipeline/stepOutputs.ts";

// ============================================================
// Merges
// Inside a workflow run, wait for several source pipelines, then start one more.
// Every arrival (and the deadline) queues a decision on pipeline.connectors; the evaluator
// runs after the arrival's transaction commits, so the last one to run sees every source.
// ============================================================

/** Longest a merge may wait for its last source (7 days). */
export const MAX_MERGE_TIMEOUT_MINUTES = 7 * 24 * 60;

// Shape of a merge message on pipeline.connectors (connector runs use connectorRunId)
export interface MergeJobMessage {
  mergeRunId: string;
}

const MINUTE_MS = 60 * 1000;

/**
 * Count a finished execution towards every active merge of its workflow that waits for its pipeline.
 * The first arrival opens the merge run and queues its deadline; each arrival queues a decision.
 */
export async function recordMergeArrivals(
  tx: OutboxTx,
  args: {
    executionId: string;
    pipelineId: string;
    workflowRunId: string;
    status: PipelineExecutionStatus;
    now: Date;
  }
): Promise<string[]> {
  const merges = await tx.pipelineMerge.findMany({
    where: {
      isActive: true,
      workflow: { runs: { some: { id: args.workflowRunId } } },
      sources: { some: { pipelineId: args.pipelineId } },
    },
    select: {
      id: true,
      timeoutMinutes: true,
      sources: { where: { pipelineId: args.pipelineId }, select: { delayMinutes: true } },
    },
  });

  const runIds: string[] = [];
  for (const merge of merges) {
    const deadlineAt = new Date(args.now.getTime() + merge.timeoutMinutes * MINUTE_MS);
    const opened = await tx.mergeRun.createMany({
      data: [{ mergeId: merge.id, workflowRunId: args.workflowRunId, deadlineAt }],
      skipDuplicates: true,
    });
    const run = await tx.mergeRun.findUniqueOrThrow({
      where: { mergeId_workflowRunId: { mergeId: merge.id, workflowRunId: args.workflowRunId } },
      select: { id: true, deadlineAt: true },
    });

    // The source counts once its own delay is up
    const delayMinutes = merge.sources[0]?.delayMinutes ?? 0;
    const countsAt = new Date(args.now.getTime() + delayMinutes * MINUTE_MS);

    // A source finishing again (e.g. after a retry) replaces its earlier arrival
    await tx.mergeArrival.upsert({
      where: { mergeRunId_pipelineId: { mergeRunId: run.id, pipelineId: args.pipelineId } },
      create: {
        mergeRunId: run.id,
        pipelineId: args.pipelineId,
        executionId: args.executionId,
        status: args.status,
        countsAt,
      },
      update: { executionId: args.executionId, status: args.status, countsAt },
    });

    if (opened.count > 0) {
      await enqueueOutboxMessage(tx, {
        destination: QUEUES.PIPELINE_CONNECTORS,
        availableAt: run.deadlineAt,
        payload: { mergeRunId: run.id } satisfies MergeJobMessage,
      });
    }
    await enqueueOutboxMessage(tx, {
      destination: QUEUES.PIPELINE_CONNECTORS,
      // A delayed source is decided on when it starts to count
      ...(delayMinutes > 0 ? { availableAt: countsAt } : {}),
      payload: { mergeRunId: run.id } satisfies MergeJobMessage,
    });
    runIds.push(run.id);
  }
  return runIds;
}

export type MergeArrivalState = {
  pipelineId: string;
  status: PipelineExecutionStatus;
  /** Before this the arrival does not count yet (the source's delay); absent = counts now */
  countsAt?: Date;
};

export type MergeSourceState = {
  pipelineId: string;
  name: string;
  /** Which outcome counts; null/absent = follow the merge's trigger rule */
  on?: ConnectorTriggerOn | null;
};

export type MergeDecision =
  | { kind: "wait" }
  | { kind: "fail"; reason: string }
  | { kind: "time_out"; reason: string }
  /** Enough sources count; evaluate the rule with this overall status */
  | { kind: "ready"; status: PipelineExecutionStatus; pipelineIds: string[] };

/** The outcome a source must have to count. */
export function sourceOutcome(
  source: Pick<MergeSourceState, "on">,
  triggerRule: MergeTriggerRule
): ConnectorTriggerOn {
  if (source.on) return source.on;
  return triggerRule === MergeTriggerRule.ALL_SUCCEEDED
    ? ConnectorTriggerOn.COMPLETED
    : ConnectorTriggerOn.FINISHED;
}

function outcomeMatches(on: ConnectorTriggerOn, status: PipelineExecutionStatus): boolean {
  switch (on) {
    case ConnectorTriggerOn.COMPLETED:
      return status === PipelineExecutionStatus.COMPLETED;
    case ConnectorTriggerOn.FAILED:
      return status === PipelineExecutionStatus.FAILED;
    case ConnectorTriggerOn.FINISHED:
      return true;
  }
}

/**
 * What a merge run should do now.
 *
 * Each source counts once it finished with its chosen outcome and its delay is up. A source that
 * finished with another outcome can never count in this run.
 * - ALL: ready once every source counts; fails as soon as one cannot; times out at the deadline.
 * - ANY: ready with the first source that counts; fails once none can; times out at the deadline.
 */
export function decideMerge(args: {
  triggerRule: MergeTriggerRule;
  waitFor?: MergeWaitFor;
  sources: MergeSourceState[];
  arrivals: MergeArrivalState[];
  deadlineAt: Date;
  now: Date;
}): MergeDecision {
  const arrived = new Map(args.arrivals.map((a) => [a.pipelineId, a]));
  const counting: string[] = [];
  const cannot: { name: string; on: ConnectorTriggerOn }[] = [];
  const pending: string[] = [];
  let anyFailed = false;

  for (const source of args.sources) {
    const arrival = arrived.get(source.pipelineId);
    const on = sourceOutcome(source, args.triggerRule);
    if (!arrival) {
      pending.push(source.name);
      continue;
    }
    if (!outcomeMatches(on, arrival.status)) {
      cannot.push({ name: source.name, on });
      continue;
    }
    if (arrival.countsAt && arrival.countsAt > args.now) {
      pending.push(source.name);
      continue;
    }
    counting.push(source.pipelineId);
    if (arrival.status === PipelineExecutionStatus.FAILED) anyFailed = true;
  }

  const describeCannot = () => {
    const didNotSucceed = cannot.filter((c) => c.on === ConnectorTriggerOn.COMPLETED);
    const didNotFail = cannot.filter((c) => c.on === ConnectorTriggerOn.FAILED);
    return [
      didNotSucceed.length > 0
        ? `Did not succeed: ${didNotSucceed.map((c) => c.name).join(", ")}`
        : null,
      didNotFail.length > 0 ? `Did not fail: ${didNotFail.map((c) => c.name).join(", ")}` : null,
    ]
      .filter(Boolean)
      .join("; ");
  };
  const status = anyFailed ? PipelineExecutionStatus.FAILED : PipelineExecutionStatus.COMPLETED;

  if ((args.waitFor ?? MergeWaitFor.ALL) === MergeWaitFor.ANY) {
    const first = counting[0];
    if (first) {
      return { kind: "ready", status: arrived.get(first)!.status, pipelineIds: [first] };
    }
    if (cannot.length === args.sources.length) {
      return { kind: "fail", reason: `None finished as chosen. ${describeCannot()}` };
    }
    if (args.now >= args.deadlineAt) {
      return { kind: "time_out", reason: `None finished in time: ${pending.join(", ")}` };
    }
    return { kind: "wait" };
  }

  if (cannot.length > 0) {
    return { kind: "fail", reason: describeCannot() };
  }
  if (pending.length > 0) {
    if (args.now >= args.deadlineAt) {
      return { kind: "time_out", reason: `Did not finish in time: ${pending.join(", ")}` };
    }
    return { kind: "wait" };
  }
  return { kind: "ready", status, pipelineIds: counting };
}

/**
 * One context for the merge's rule: every source's step results side by side. Step ids are
 * unique across pipelines, so `stepOutputs.<stepId>` paths stay unambiguous.
 */
export function mergeSourceContexts(contexts: unknown[]): Record<string, unknown> {
  const stepOutputs: Record<string, unknown> = {};
  for (const context of contexts) {
    if (context && typeof context === "object") {
      const outputs = (context as Record<string, unknown>)[STEP_OUTPUTS_KEY];
      if (outputs && typeof outputs === "object") {
        Object.assign(stepOutputs, outputs);
      }
    }
  }
  return { [STEP_OUTPUTS_KEY]: stepOutputs };
}
