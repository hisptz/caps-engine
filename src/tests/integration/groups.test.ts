import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ConnectorCheckErrorPolicy,
  ConnectorRunStatus,
  ConnectorTriggerOn,
  MergeRunStatus,
  MergeTriggerRule,
  MergeWaitFor,
  PipelineExecutionStatus,
  type PrismaClient,
} from "@db/client";
import { finishExecution } from "@/shared/pipeline/finishExecution.ts";
import { ConnectorEvaluator } from "@/services/worker/services/runners/connector.ts";
import { MergeEvaluator } from "@/services/worker/services/runners/merge.ts";
import { ApiError } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import { clearExecutionData, createTestPrisma, seedPipeline } from "../utils/helpers.ts";

// The API services read the shared client; point them at the test database
const db = vi.hoisted((): { client: unknown } => ({ client: undefined }));
vi.mock("@/services/api/utils/db.ts", () => ({
  get apiDb() {
    return db.client;
  },
}));

const { WorkflowService } = await import("@/services/api/modules/workflows/service.ts");
const { ConnectorService } = await import("@/services/api/modules/connectors/service.ts");
const { GroupService } = await import("@/services/api/modules/groups/service.ts");
const { MergeService } = await import("@/services/api/modules/merges/service.ts");

// ============================================================
// Parallel groups, starting a pipeline once per workflow run, and merges whose sources each
// have their own rule, against a real database.
// ============================================================

let prisma: PrismaClient;
let workflows: InstanceType<typeof WorkflowService>;
let connectors: InstanceType<typeof ConnectorService>;
let groups: InstanceType<typeof GroupService>;
let merges: InstanceType<typeof MergeService>;
let connectorEvaluator: ConnectorEvaluator;
let mergeEvaluator: MergeEvaluator;

beforeAll(() => {
  prisma = createTestPrisma();
  db.client = prisma;
  workflows = new WorkflowService();
  connectors = new ConnectorService();
  groups = new GroupService();
  merges = new MergeService();
  connectorEvaluator = new ConnectorEvaluator({ prisma });
  mergeEvaluator = new MergeEvaluator({ prisma });
});

afterAll(async () => {
  await prisma.$disconnect();
});

afterEach(async () => {
  await clearExecutionData(prisma);
});

async function expectApiError(promise: Promise<unknown>, code: string) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
}

let seq = 0;
async function seedWorkflow<N extends string>(
  names: N[],
  opts: { startPipelinesOnce?: boolean } = {}
) {
  seq += 1;
  const workflow = await workflows.createWorkflow({
    name: `wf-${Date.now()}-${seq}`,
    isActive: true,
    startPipelinesOnce: opts.startPipelinesOnce,
  });
  const pipelines = {} as Record<N, { id: string }>;
  for (const name of names) {
    const pipeline = await seedPipeline(prisma, { name: `${name}-${Date.now()}-${seq}` });
    await workflows.addPipeline(workflow.id, pipeline.id);
    pipelines[name] = pipeline;
  }
  return { workflow, p: pipelines };
}

const connectorDefaults = {
  on: ConnectorTriggerOn.COMPLETED,
  onCheckError: ConnectorCheckErrorPolicy.OTHERWISE,
  inputMapping: {},
  delayMinutes: 0,
  requiresApproval: false,
  isActive: true,
} as const;

/** Finish an execution and decide every connector run it created. */
async function finishAndDecide(execution: { id: string; pipelineId: string }) {
  const runIds = await prisma.$transaction((tx) =>
    finishExecution(tx, {
      executionId: execution.id,
      pipelineId: execution.pipelineId,
      status: PipelineExecutionStatus.COMPLETED,
    })
  );
  for (const id of runIds) await connectorEvaluator.handle(id);
  return runIds;
}

describe("parallel groups", () => {
  it("starts every pipeline of the group in the same workflow run", async () => {
    const { workflow, p } = await seedWorkflow(["source", "a", "b"]);
    const group = await groups.createGroup({
      name: "Pull data",
      workflowId: workflow.id,
      pipelineIds: [p.a.id, p.b.id],
    });
    await connectors.createConnector({
      ...connectorDefaults,
      name: "then pull",
      sourcePipelineId: p.source.id,
      targetGroupId: group.id,
    });

    const detail = await workflows.getWorkflow(workflow.id);
    expect(detail.entryPipelineIds).toEqual([p.source.id]);
    expect(detail.groups).toHaveLength(1);

    const { workflowRunId } = await workflows.runWorkflow(workflow.id);
    const source = await prisma.pipelineExecution.findFirstOrThrow({ where: { workflowRunId } });
    const [runId] = await finishAndDecide(source);

    const run = await prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe(ConnectorRunStatus.FIRED);
    expect(run.startedExecutionIds).toHaveLength(2);
    const started = await prisma.pipelineExecution.findMany({
      where: { id: { in: run.startedExecutionIds } },
    });
    expect(started.map((e) => e.pipelineId).sort()).toEqual([p.a.id, p.b.id].sort());
    expect(started.every((e) => e.workflowRunId === workflowRunId)).toBe(true);
  });

  it("refuses a connector to a group that would close a loop", async () => {
    const { workflow, p } = await seedWorkflow(["source", "a", "b"]);
    const group = await groups.createGroup({
      name: "Pull data",
      workflowId: workflow.id,
      pipelineIds: [p.a.id, p.b.id],
    });
    await connectors.createConnector({
      ...connectorDefaults,
      name: "a to source",
      sourcePipelineId: p.a.id,
      targetPipelineId: p.source.id,
    });
    await expectApiError(
      connectors.createConnector({
        ...connectorDefaults,
        name: "source to group",
        sourcePipelineId: p.source.id,
        targetGroupId: group.id,
      }),
      ApiErrorCode.CONNECTOR_CREATES_CYCLE
    );
  });

  it("will not delete a group a connector starts, or take its pipeline out of the workflow", async () => {
    const { workflow, p } = await seedWorkflow(["source", "a", "b"]);
    const group = await groups.createGroup({
      name: "Pull data",
      workflowId: workflow.id,
      pipelineIds: [p.a.id, p.b.id],
    });
    await connectors.createConnector({
      ...connectorDefaults,
      name: "then pull",
      sourcePipelineId: p.source.id,
      targetGroupId: group.id,
    });
    await expectApiError(groups.deleteGroup(group.id), ApiErrorCode.GROUP_IN_USE);
    await expectApiError(workflows.removePipeline(workflow.id, p.a.id), ApiErrorCode.GROUP_IN_USE);
  });

  it("needs exactly one target", async () => {
    const { p } = await seedWorkflow(["source", "a"]);
    await expectApiError(
      connectors.createConnector({
        ...connectorDefaults,
        name: "nothing",
        sourcePipelineId: p.source.id,
      }),
      ApiErrorCode.CONNECTOR_TARGET_INVALID
    );
  });
});

describe("start each pipeline once per workflow run", () => {
  async function twoPathsToAnalytics(startPipelinesOnce: boolean) {
    const { workflow, p } = await seedWorkflow(["source", "a", "b", "analytics"], {
      startPipelinesOnce,
    });
    const group = await groups.createGroup({
      name: "both",
      workflowId: workflow.id,
      pipelineIds: [p.a.id, p.b.id],
    });
    await connectors.createConnector({
      ...connectorDefaults,
      name: "fan out",
      sourcePipelineId: p.source.id,
      targetGroupId: group.id,
    });
    for (const from of [p.a, p.b]) {
      await connectors.createConnector({
        ...connectorDefaults,
        name: `to analytics from ${from.id}`,
        sourcePipelineId: from.id,
        targetPipelineId: p.analytics.id,
      });
    }
    const { workflowRunId } = await workflows.runWorkflow(workflow.id);
    const source = await prisma.pipelineExecution.findFirstOrThrow({ where: { workflowRunId } });
    await finishAndDecide(source);
    const fannedOut = await prisma.pipelineExecution.findMany({
      where: { workflowRunId, pipelineId: { in: [p.a.id, p.b.id] } },
    });
    const reasons: (string | null)[] = [];
    for (const execution of fannedOut) {
      for (const id of await finishAndDecide(execution)) {
        reasons.push((await prisma.connectorRun.findUniqueOrThrow({ where: { id } })).reason);
      }
      // Finish analytics before the next path arrives, so only the workflow setting can stop it
      const running = await prisma.pipelineExecution.findMany({
        where: {
          workflowRunId,
          pipelineId: p.analytics.id,
          status: PipelineExecutionStatus.PENDING,
        },
      });
      for (const analytics of running) await finishAndDecide(analytics);
    }
    const count = await prisma.pipelineExecution.count({
      where: { workflowRunId, pipelineId: p.analytics.id },
    });
    return { count, reasons };
  }

  it("starts a pipeline reached by two paths once when the workflow asks", async () => {
    const { count, reasons } = await twoPathsToAnalytics(true);
    expect(count).toBe(1);
    expect(reasons.join(" ")).toContain("Already started in this workflow run");
  });

  it("starts it for each path otherwise", async () => {
    await expect(twoPathsToAnalytics(false)).resolves.toMatchObject({ count: 2 });
  });
});

describe("merge sources with their own rule", () => {
  it("counts a source that should fail when it fails, and starts with any one", async () => {
    const { workflow, p } = await seedWorkflow(["primary", "backup", "report"]);
    const merge = await merges.createMerge({
      name: "first answer",
      workflowId: workflow.id,
      sources: [
        { pipelineId: p.primary.id, on: ConnectorTriggerOn.FAILED, delayMinutes: 0 },
        { pipelineId: p.backup.id, on: null, delayMinutes: 0 },
      ],
      targetPipelineId: p.report.id,
      triggerRule: MergeTriggerRule.ALL_SUCCEEDED,
      waitFor: MergeWaitFor.ANY,
      timeoutMinutes: 60,
      isActive: true,
    });
    expect(merge.sources.find((s) => s.pipelineId === p.primary.id)?.on).toBe(
      ConnectorTriggerOn.FAILED
    );

    const { workflowRunId } = await workflows.runWorkflow(workflow.id);
    const primary = await prisma.pipelineExecution.findFirstOrThrow({
      where: { workflowRunId, pipelineId: p.primary.id },
    });
    await prisma.$transaction((tx) =>
      finishExecution(tx, {
        executionId: primary.id,
        pipelineId: primary.pipelineId,
        status: PipelineExecutionStatus.FAILED,
      })
    );
    const run = await prisma.mergeRun.findFirstOrThrow({ where: { mergeId: merge.id } });
    await mergeEvaluator.handle(run.id);

    const decided = await prisma.mergeRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(decided.status).toBe(MergeRunStatus.FIRED);
    const report = await prisma.pipelineExecution.findUniqueOrThrow({
      where: { id: decided.targetExecutionId! },
    });
    expect(report.pipelineId).toBe(p.report.id);
  });

  it("refuses both ways of listing sources at once", async () => {
    const { workflow, p } = await seedWorkflow(["a", "b", "c"]);
    const { createMergeBody } = await import("@/services/api/modules/merges/model.ts");
    expect(
      createMergeBody.safeParse({
        name: "x",
        workflowId: workflow.id,
        sourcePipelineIds: [p.a.id, p.b.id],
        sources: [{ pipelineId: p.a.id }, { pipelineId: p.b.id }],
        targetPipelineId: p.c.id,
      }).success
    ).toBe(false);
  });
});
