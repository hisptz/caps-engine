import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ConnectorRunStatus,
  ConnectorTriggerOn,
  PipelineExecutionStatus,
  type PrismaClient,
} from "@db/client";
import { finishExecution } from "@/shared/pipeline/finishExecution.ts";
import { ConnectorEvaluator } from "@/services/worker/services/runners/connector.ts";
import { QUEUES } from "@/services/worker/constants/monitor.ts";
import { ApiError } from "@/shared/api/errors.ts";
import {
  clearExecutionData,
  createTestPrisma,
  seedExecution,
  seedPipeline,
} from "../utils/helpers.ts";

// The API services read the shared client; point them at the test database
const db = vi.hoisted((): { client: unknown } => ({ client: undefined }));
vi.mock("@/services/api/utils/db.ts", () => ({
  get apiDb() {
    return db.client;
  },
}));

const { ConnectorService } = await import("@/services/api/modules/connectors/service.ts");

// ============================================================
// Connectors that wait for approval, against a real database: the evaluator
// parks the run, and a person approves or rejects it through the API service.
// ============================================================

let prisma: PrismaClient;
let evaluator: ConnectorEvaluator;
let connectors: InstanceType<typeof ConnectorService>;

beforeAll(() => {
  prisma = createTestPrisma();
  db.client = prisma;
  evaluator = new ConnectorEvaluator({ prisma });
  connectors = new ConnectorService();
});

afterAll(async () => {
  await prisma.$disconnect();
});

afterEach(async () => {
  await clearExecutionData(prisma);
});

async function parkedRun() {
  const source = await seedPipeline(prisma);
  const target = await seedPipeline(prisma);
  await prisma.pipelineConnector.create({
    data: {
      name: "review data",
      sourcePipelineId: source.id,
      targetPipelineId: target.id,
      on: ConnectorTriggerOn.COMPLETED,
      requiresApproval: true,
    },
  });
  const execution = await seedExecution(prisma, source.id, {
    status: PipelineExecutionStatus.RUNNING,
  });
  const [runId] = await prisma.$transaction((tx) =>
    finishExecution(tx, {
      executionId: execution.id,
      pipelineId: source.id,
      status: PipelineExecutionStatus.COMPLETED,
    })
  );
  await evaluator.handle(runId!);
  return { runId: runId!, target, execution };
}

describe("connectors that wait for approval", () => {
  it("parks the run and starts nothing until someone decides", async () => {
    const { runId, target } = await parkedRun();

    const run = await prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe(ConnectorRunStatus.AWAITING_APPROVAL);
    expect(run.awaitingApprovalSince).not.toBeNull();
    await expect(
      prisma.pipelineExecution.count({ where: { pipelineId: target.id } })
    ).resolves.toBe(0);
  });

  it("starts the target once approved", async () => {
    const { runId, target } = await parkedRun();
    await prisma.outboxMessage.deleteMany();

    await connectors.approveConnectorRun(runId, { decidedBy: "allen", note: "looks fine" });

    const approved = await prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    expect(approved.status).toBe(ConnectorRunStatus.WAITING);
    expect(approved.decidedBy).toBe("allen");
    expect(approved.decisionNote).toBe("looks fine");
    const message = await prisma.outboxMessage.findFirstOrThrow({
      where: { destination: QUEUES.PIPELINE_CONNECTORS },
    });
    expect(message.payload).toEqual({ connectorRunId: runId });

    await evaluator.handle(runId);

    const fired = await prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    expect(fired.status).toBe(ConnectorRunStatus.FIRED);
    const started = await prisma.pipelineExecution.findUniqueOrThrow({
      where: { id: fired.targetExecutionId! },
    });
    expect(started.pipelineId).toBe(target.id);
  });

  it("ends the run and starts nothing when rejected", async () => {
    const { runId, target } = await parkedRun();

    await connectors.rejectConnectorRun(runId, { decidedBy: "allen", note: "rainfall gaps" });

    const rejected = await prisma.connectorRun.findUniqueOrThrow({ where: { id: runId } });
    expect(rejected.status).toBe(ConnectorRunStatus.REJECTED);
    expect(rejected.reason).toContain("rainfall gaps");
    await evaluator.handle(runId);
    await expect(
      prisma.pipelineExecution.count({ where: { pipelineId: target.id } })
    ).resolves.toBe(0);
  });

  it("refuses to approve a run twice", async () => {
    const { runId } = await parkedRun();
    await connectors.approveConnectorRun(runId, { decidedBy: "allen" });

    await expect(connectors.approveConnectorRun(runId, { decidedBy: "allen" })).rejects.toThrow(
      ApiError
    );
  });
});
