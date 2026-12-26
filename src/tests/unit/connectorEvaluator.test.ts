import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConcurrencyPolicy,
  ConnectorCheckErrorPolicy,
  ConnectorRunStatus,
  PipelineExecutionStatus,
} from "@db/client";
import { ConnectorEvaluator } from "@/services/worker/services/runners/connector.ts";
import { MAX_CONNECTOR_CHAIN_DEPTH } from "@/shared/pipeline/connectors.ts";

const CONNECTOR_RUN_ID = "run-1";
const SOURCE_EXECUTION_ID = "source-exec";
const TARGET_PIPELINE_ID = "target-pipe";
const TARGET_EXECUTION_ID = "target-exec";
const OTHERWISE_PIPELINE_ID = "otherwise-pipe";

type RunOverrides = {
  status?: ConnectorRunStatus;
  condition?: unknown;
  isActive?: boolean;
  chainDepth?: number;
  inputMapping?: Record<string, string>;
  otherwisePipelineId?: string;
  check?: unknown;
  targetGroup?: { members: { pipelineId: string }[] };
  onCheckError?: ConnectorCheckErrorPolicy;
  requiresApproval?: boolean;
  decidedAt?: Date | null;
};

function buildRun(overrides: RunOverrides = {}) {
  return {
    id: CONNECTOR_RUN_ID,
    status: overrides.status ?? ConnectorRunStatus.WAITING,
    sourceStatus: PipelineExecutionStatus.COMPLETED,
    sourceExecutionId: SOURCE_EXECUTION_ID,
    decidedAt: overrides.decidedAt ?? null,
    connector: {
      id: "connector-1",
      name: "Notify on alerts",
      isActive: overrides.isActive ?? true,
      condition: overrides.condition ?? null,
      inputMapping: overrides.inputMapping ?? { count: "step_0_output.count" },
      targetPipelineId: TARGET_PIPELINE_ID,
      otherwisePipelineId: overrides.otherwisePipelineId ?? null,
      check: overrides.check ?? null,
      targetGroup: overrides.targetGroup ?? null,
      otherwiseGroup: null,
      onCheckError: overrides.onCheckError ?? ConnectorCheckErrorPolicy.OTHERWISE,
      requiresApproval: overrides.requiresApproval ?? false,
    },
    sourceExecution: {
      id: SOURCE_EXECUTION_ID,
      context: { step_0_output: { count: 4 } },
      chainDepth: overrides.chainDepth ?? 0,
    },
  };
}

function createPrisma() {
  const prisma = {
    connectorRun: {
      findUnique: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue({}),
    },
    pipeline: {
      findUnique: vi.fn().mockResolvedValue({
        id: TARGET_PIPELINE_ID,
        isActive: true,
        concurrencyPolicy: ConcurrencyPolicy.ALLOW,
      }),
    },
    pipelineExecution: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: TARGET_EXECUTION_ID }),
      update: vi.fn(),
    },
    executionLog: { create: vi.fn().mockResolvedValue({}) },
    outboxMessage: { create: vi.fn().mockResolvedValue({ id: "outbox-1" }) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  return prisma;
}

describe("ConnectorEvaluator", () => {
  let prisma: ReturnType<typeof createPrisma>;
  let evaluator: ConnectorEvaluator;

  beforeEach(() => {
    prisma = createPrisma();
    evaluator = new ConnectorEvaluator({ prisma: prisma as never });
  });

  it("fires: starts the target with mapped input and records the execution", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({ condition: { ">": [{ var: "context.step_0_output.count" }, 0] } })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
      data: {
        status: ConnectorRunStatus.FIRED,
        startedOtherwise: false,
        evaluatedAt: expect.any(Date),
      },
    });
    expect(prisma.pipelineExecution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        pipelineId: TARGET_PIPELINE_ID,
        triggeredBy: "connector",
        chainDepth: 1,
        context: expect.objectContaining({ count: 4 }),
      }),
    });
    expect(prisma.connectorRun.update).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID },
      data: { targetExecutionId: TARGET_EXECUTION_ID },
    });
  });

  it("waits for approval instead of deciding when the connector requires it", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(buildRun({ requiresApproval: true }));

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
      data: {
        status: ConnectorRunStatus.AWAITING_APPROVAL,
        awaitingApprovalSince: expect.any(Date),
      },
    });
    expect(prisma.executionLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        executionId: SOURCE_EXECUTION_ID,
        message: 'Connector "Notify on alerts" is waiting for approval',
      }),
    });
    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  it("decides as usual once approved", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({ requiresApproval: true, decidedAt: new Date() })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ConnectorRunStatus.FIRED }),
      })
    );
    expect(prisma.pipelineExecution.create).toHaveBeenCalled();
  });

  it("ignores a run that is waiting for approval (not yet approved)", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({ requiresApproval: true, status: ConnectorRunStatus.AWAITING_APPROVAL })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).not.toHaveBeenCalled();
    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  it("ends NOT_MET when the rule is false and starts nothing", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({ condition: { ">": [{ var: "context.step_0_output.count" }, 10] } })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
      data: expect.objectContaining({ status: ConnectorRunStatus.NOT_MET }),
    });
    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  it("starts the otherwise pipeline when the rule is false and one is set", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({
        condition: { ">": [{ var: "context.step_0_output.count" }, 10] },
        otherwisePipelineId: OTHERWISE_PIPELINE_ID,
      })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
      data: expect.objectContaining({
        status: ConnectorRunStatus.FIRED,
        startedOtherwise: true,
      }),
    });
    expect(prisma.pipeline.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: OTHERWISE_PIPELINE_ID } })
    );
    expect(prisma.pipelineExecution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ pipelineId: OTHERWISE_PIPELINE_ID }),
    });
    expect(prisma.executionLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        executionId: SOURCE_EXECUTION_ID,
        message: expect.stringContaining("rule not met, started the otherwise pipeline"),
      }),
    });
  });

  it("still starts the target, not the otherwise pipeline, when the rule is met", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({
        condition: { ">": [{ var: "context.step_0_output.count" }, 0] },
        otherwisePipelineId: OTHERWISE_PIPELINE_ID,
      })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.pipelineExecution.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ pipelineId: TARGET_PIPELINE_ID }),
    });
  });

  it("ends CANCELLED when the connector was deactivated", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(buildRun({ isActive: false }));

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ConnectorRunStatus.CANCELLED }),
      })
    );
    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  it("ends FAILED when the chain of connectors is too long", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({ chainDepth: MAX_CONNECTOR_CHAIN_DEPTH })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: ConnectorRunStatus.FAILED }),
      })
    );
    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  it("ends SKIPPED when the target's concurrency policy refuses to start", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(buildRun());
    prisma.pipeline.findUnique.mockResolvedValue({
      id: TARGET_PIPELINE_ID,
      isActive: true,
      concurrencyPolicy: ConcurrencyPolicy.SKIP,
    });
    prisma.pipelineExecution.findFirst.mockResolvedValue({ id: "already-running" });

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
    expect(prisma.connectorRun.update).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID },
      data: { status: ConnectorRunStatus.SKIPPED, reason: expect.stringContaining("SKIP policy") },
    });
  });

  it("ignores a run that is no longer waiting (duplicate delivery)", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(
      buildRun({ status: ConnectorRunStatus.FIRED })
    );

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.connectorRun.updateMany).not.toHaveBeenCalled();
    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  it("does not start the target if another evaluator claimed the run first", async () => {
    prisma.connectorRun.findUnique.mockResolvedValue(buildRun());
    prisma.connectorRun.updateMany.mockResolvedValue({ count: 0 });

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
  });

  describe("with a DHIS2 data check", () => {
    const CHECK = {
      type: "dhis2Data",
      dataElements: ["abcdefghijk"],
      orgUnit: { levels: [2] },
      period: { mode: "run", periodType: "MONTHLY" },
      minCompleteness: 80,
    };
    const result = (completeness: number) => ({
      found: completeness,
      expected: 100,
      completeness,
      periods: ["202611"],
      orgUnitCount: 10,
      minCompleteness: 80,
      met: completeness >= 80,
    });
    const withCheck = (runCheck: ReturnType<typeof vi.fn>) =>
      new ConnectorEvaluator({ prisma: prisma as never, runCheck: runCheck as never });

    it("starts the yes path when enough data is in", async () => {
      prisma.connectorRun.findUnique.mockResolvedValue(
        buildRun({ check: CHECK, otherwisePipelineId: OTHERWISE_PIPELINE_ID })
      );
      await withCheck(vi.fn().mockResolvedValue(result(90))).handle(CONNECTOR_RUN_ID);

      expect(prisma.pipelineExecution.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ pipelineId: TARGET_PIPELINE_ID }),
      });
      expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
        where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
        data: expect.objectContaining({
          status: ConnectorRunStatus.FIRED,
          startedOtherwise: false,
          checkResult: expect.objectContaining({ met: true, completeness: 90 }),
        }),
      });
    });

    it("starts the no path when too little data is in", async () => {
      prisma.connectorRun.findUnique.mockResolvedValue(
        buildRun({ check: CHECK, otherwisePipelineId: OTHERWISE_PIPELINE_ID })
      );
      await withCheck(vi.fn().mockResolvedValue(result(40))).handle(CONNECTOR_RUN_ID);

      expect(prisma.pipelineExecution.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ pipelineId: OTHERWISE_PIPELINE_ID }),
      });
    });

    it("ends NOT_MET with the numbers when there is no no path", async () => {
      prisma.connectorRun.findUnique.mockResolvedValue(buildRun({ check: CHECK }));
      await withCheck(vi.fn().mockResolvedValue(result(40))).handle(CONNECTOR_RUN_ID);

      expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
        where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
        data: expect.objectContaining({
          status: ConnectorRunStatus.NOT_MET,
          reason: expect.stringContaining("40% of the values are in DHIS2"),
        }),
      });
    });

    it.each([
      [ConnectorCheckErrorPolicy.OTHERWISE, OTHERWISE_PIPELINE_ID],
      [ConnectorCheckErrorPolicy.TARGET, TARGET_PIPELINE_ID],
    ])("follows the chosen path when the check cannot run (%s)", async (policy, started) => {
      prisma.connectorRun.findUnique.mockResolvedValue(
        buildRun({
          check: CHECK,
          onCheckError: policy,
          otherwisePipelineId: OTHERWISE_PIPELINE_ID,
        })
      );
      await withCheck(vi.fn().mockRejectedValue(new Error("DHIS2 is down"))).handle(
        CONNECTOR_RUN_ID
      );

      expect(prisma.pipelineExecution.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ pipelineId: started }),
      });
    });

    it("ends FAILED when told to stop if the check cannot run", async () => {
      prisma.connectorRun.findUnique.mockResolvedValue(
        buildRun({ check: CHECK, onCheckError: ConnectorCheckErrorPolicy.FAIL })
      );
      await withCheck(vi.fn().mockRejectedValue(new Error("DHIS2 is down"))).handle(
        CONNECTOR_RUN_ID
      );

      expect(prisma.pipelineExecution.create).not.toHaveBeenCalled();
      expect(prisma.connectorRun.updateMany).toHaveBeenCalledWith({
        where: { id: CONNECTOR_RUN_ID, status: ConnectorRunStatus.WAITING },
        data: expect.objectContaining({
          status: ConnectorRunStatus.FAILED,
          reason: "Check could not run: DHIS2 is down",
          checkResult: { error: "DHIS2 is down" },
        }),
      });
    });
  });

  it("starts every pipeline of a parallel group", async () => {
    const run = buildRun({ targetGroup: { members: [{ pipelineId: "a" }, { pipelineId: "b" }] } });
    prisma.connectorRun.findUnique.mockResolvedValue({
      ...run,
      connector: { ...run.connector, targetPipelineId: null },
    });
    prisma.pipelineExecution.create
      .mockResolvedValueOnce({ id: "exec-a" })
      .mockResolvedValueOnce({ id: "exec-b" });

    await evaluator.handle(CONNECTOR_RUN_ID);

    expect(prisma.pipelineExecution.create).toHaveBeenCalledTimes(2);
    expect(prisma.connectorRun.update).toHaveBeenCalledWith({
      where: { id: CONNECTOR_RUN_ID },
      data: { targetExecutionId: "exec-a", startedExecutionIds: ["exec-a", "exec-b"] },
    });
  });
});
