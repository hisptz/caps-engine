import { describe, it, expect, vi, beforeEach } from "vitest";
import { PipelineExecutionStatus } from "@db/client.ts";
import { DlxMonitor } from "@/services/worker/services/monitor/monitor.ts";
import { logger } from "@/shared/utils";
import type { ConsumeMessage } from "amqplib";
import type { PrismaClient } from "@db/client.ts";

// ============================================================
// DlxMonitor unit tests — fully mocked Prisma + channel
// No real database or RabbitMQ needed.
// ============================================================

// ============================================================
// Mock factories
// ============================================================

type MockPrisma = {
  pipelineExecution: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  executionLog: {
    create: ReturnType<typeof vi.fn>;
  };
  pipelineConnector: {
    findMany: ReturnType<typeof vi.fn>;
  };
  connectorRun: {
    updateMany: ReturnType<typeof vi.fn>;
  };
  mergeRun: {
    updateMany: ReturnType<typeof vi.fn>;
  };
  stepExecution: {
    findUnique: ReturnType<typeof vi.fn>;
  };
  $transaction: ReturnType<typeof vi.fn>;
};

function buildMockPrisma(): MockPrisma {
  const prisma = {
    pipelineExecution: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    executionLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    pipelineConnector: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    connectorRun: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    mergeRun: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    stepExecution: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
  return prisma;
}

function buildMockChannel() {
  return {
    sendToQueue: vi.fn().mockReturnValue(true),
    consume: vi
      .fn()
      .mockImplementation((_queue: string, handler: (msg: ConsumeMessage) => Promise<void>) => {
        // Capture the handler so tests can invoke it
        capturedConsumeHandler = handler;
        return { consumerTag: "test-tag" };
      }),
    ack: vi.fn(),
    nack: vi.fn(),
  };
}

// Shared state to capture the consume callback registered by DlxMonitor.start()
let capturedConsumeHandler: ((msg: ConsumeMessage) => Promise<void>) | null = null;

function deathOn(queue: string): Record<string, unknown> {
  return {
    "x-death": [
      {
        queue,
        reason: "rejected",
        time: { value: Math.floor(Date.now() / 1000) },
        count: 1,
        "routing-keys": [queue],
        exchange: "",
      },
    ],
    "x-first-death-queue": queue,
  };
}

function buildDeadMessage(
  body: Record<string, unknown>,
  headers: Record<string, unknown> = {}
): ConsumeMessage {
  return {
    content: Buffer.from(JSON.stringify(body)),
    properties: {
      headers: {
        "x-death": [
          {
            queue: "pipeline.executions",
            reason: "rejected",
            time: { value: Math.floor(Date.now() / 1000) },
            count: 1,
            "routing-keys": ["pipeline.executions"],
            exchange: "",
          },
        ],
        "x-first-death-queue": "pipeline.executions",
        "x-first-death-reason": "rejected",
        ...headers,
      },
      contentType: "application/json",
      contentEncoding: undefined,
      deliveryMode: 2,
      priority: undefined,
      correlationId: undefined,
      replyTo: undefined,
      expiration: undefined,
      messageId: undefined,
      timestamp: undefined,
      type: undefined,
      userId: undefined,
      appId: undefined,
      clusterId: undefined,
    },
    fields: {
      deliveryTag: 1,
      redelivered: false,
      exchange: "caps.dlx",
      routingKey: "pipeline.executions",
      consumerTag: "test-tag",
      messageCount: undefined,
    },
  } as unknown as ConsumeMessage;
}

// ============================================================
// Test setup
// ============================================================

let mockPrisma: MockPrisma;
let mockChannel: ReturnType<typeof buildMockChannel>;

beforeEach(async () => {
  capturedConsumeHandler = null;
  mockPrisma = buildMockPrisma();
  mockChannel = buildMockChannel();
  // Start the monitor so the consume handler is captured
  const monitor = new DlxMonitor(mockPrisma as unknown as PrismaClient, mockChannel as never);
  await monitor.start();
});

// ============================================================
// Tests
// ============================================================

describe("DlxMonitor — dead message handling", () => {
  it("marks a WAITING connector run FAILED when its connector message is dead-lettered", async () => {
    await capturedConsumeHandler!(
      buildDeadMessage(
        { connectorRunId: "d4a99fe6-81c5-5735-83cc-6c64f97e810a" },
        deathOn("pipeline.connectors")
      )
    );

    expect(mockPrisma.connectorRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "d4a99fe6-81c5-5735-83cc-6c64f97e810a", status: "WAITING" },
        data: expect.objectContaining({ status: "FAILED" }),
      })
    );
    expect(mockPrisma.pipelineExecution.update).not.toHaveBeenCalled();
    expect(mockChannel.ack).toHaveBeenCalled();
  });

  it("marks a WAITING merge run FAILED when its merge message is dead-lettered", async () => {
    await capturedConsumeHandler!(
      buildDeadMessage(
        { mergeRunId: "bea4e719-b33b-5b3d-9468-099c9e048d19" },
        deathOn("pipeline.connectors")
      )
    );

    expect(mockPrisma.mergeRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "bea4e719-b33b-5b3d-9468-099c9e048d19", status: "WAITING" },
        data: expect.objectContaining({ status: "FAILED" }),
      })
    );
    expect(mockPrisma.connectorRun.updateMany).not.toHaveBeenCalled();
    expect(mockChannel.ack).toHaveBeenCalled();
  });

  it("marks execution FAILED when dead message arrives and execution is in RUNNING state", async () => {
    const executionId = "351c07ea-0cbe-5d8c-98d8-6ad2e155b26c";
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      status: PipelineExecutionStatus.RUNNING,
    });

    await capturedConsumeHandler!(buildDeadMessage({ executionId }));

    expect(mockPrisma.pipelineExecution.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: executionId },
        data: expect.objectContaining({
          status: PipelineExecutionStatus.FAILED,
          finishedAt: expect.any(Date),
        }),
      })
    );
    expect(mockChannel.ack).toHaveBeenCalled();
  });

  it("marks execution FAILED when execution is in AWAITING_STEP state", async () => {
    const executionId = "4b71297c-b9c8-5961-9a1c-c5a8b4fd10ae";
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      status: PipelineExecutionStatus.AWAITING_STEP,
    });

    await capturedConsumeHandler!(buildDeadMessage({ executionId }));

    expect(mockPrisma.pipelineExecution.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: executionId },
        data: expect.objectContaining({ status: PipelineExecutionStatus.FAILED }),
      })
    );
  });

  it("marks execution FAILED when execution is in PENDING state", async () => {
    const executionId = "5df0a19d-b6ac-5f0d-905e-ceff1a14d93b";
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      status: PipelineExecutionStatus.PENDING,
    });

    await capturedConsumeHandler!(buildDeadMessage({ executionId }));

    expect(mockPrisma.pipelineExecution.update).toHaveBeenCalled();
  });

  it("does NOT update execution when it is already COMPLETED", async () => {
    const executionId = "e56ee087-d682-56f7-ab25-00daae5649bd";
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      status: PipelineExecutionStatus.COMPLETED,
    });

    await capturedConsumeHandler!(buildDeadMessage({ executionId }));

    expect(mockPrisma.pipelineExecution.update).not.toHaveBeenCalled();
  });

  it("does NOT update execution when it is already FAILED", async () => {
    const executionId = "75e590a3-cae1-53ce-9acf-4e9e0a77d198";
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      status: PipelineExecutionStatus.FAILED,
    });

    await capturedConsumeHandler!(buildDeadMessage({ executionId }));

    expect(mockPrisma.pipelineExecution.update).not.toHaveBeenCalled();
  });

  it("creates an ExecutionLog entry for dead-lettered active executions", async () => {
    const executionId = "94a80a98-3c41-5f63-b607-c3840b17508d";
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      status: PipelineExecutionStatus.RUNNING,
    });

    await capturedConsumeHandler!(buildDeadMessage({ executionId }));

    expect(mockPrisma.executionLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          executionId,
          level: "ERROR",
          message: expect.stringContaining("dead-lettered"),
        }),
      })
    );
  });

  it("logs a warning and does not throw when no executionId in body", async () => {
    const loggerSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue(null);

    const msg = buildDeadMessage({ someOtherField: "data", executionId: undefined });
    // Remove executionId entirely
    const bodyWithoutId = { someOtherField: "data" };
    const msgWithoutId: ConsumeMessage = {
      ...msg,
      content: Buffer.from(JSON.stringify(bodyWithoutId)),
    };

    await expect(capturedConsumeHandler!(msgWithoutId)).resolves.toBeUndefined();
    expect(mockPrisma.pipelineExecution.update).not.toHaveBeenCalled();
    expect(loggerSpy).toHaveBeenCalled();
  });

  it("handles unparseable message body gracefully without throwing", async () => {
    const loggerSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);

    const badMsg: ConsumeMessage = {
      content: Buffer.from("not-valid-json{{{{"),
      properties: {
        headers: {},
        contentType: "application/json",
        contentEncoding: undefined,
        deliveryMode: 2,
        priority: undefined,
        correlationId: undefined,
        replyTo: undefined,
        expiration: undefined,
        messageId: undefined,
        timestamp: undefined,
        type: undefined,
        userId: undefined,
        appId: undefined,
        clusterId: undefined,
      },
      fields: {
        deliveryTag: 2,
        redelivered: false,
        exchange: "caps.dlx",
        routingKey: "",
        consumerTag: "test-tag",
        messageCount: undefined,
      },
    } as unknown as ConsumeMessage;

    await expect(capturedConsumeHandler!(badMsg)).resolves.toBeUndefined();
    expect(loggerSpy).toHaveBeenCalledWith(
      expect.stringContaining("Could not parse"),
      expect.anything()
    );
    expect(mockPrisma.pipelineExecution.update).not.toHaveBeenCalled();
  });

  it("acks the message even when the execution is not found", async () => {
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue(null);

    await capturedConsumeHandler!(
      buildDeadMessage({ executionId: "60316545-26d4-5b93-902f-9052a7765c23" })
    );

    expect(mockChannel.ack).toHaveBeenCalled();
  });

  it("acks the message even after a DB error to prevent infinite dead-letter loop", async () => {
    const loggerSpy = vi.spyOn(logger, "error").mockImplementation(() => logger);
    mockPrisma.pipelineExecution.findUnique.mockRejectedValue(new Error("DB connection lost"));

    await expect(
      capturedConsumeHandler!(
        buildDeadMessage({ executionId: "4bf72f89-78bf-5063-8963-854d62244e7c" })
      )
    ).resolves.toBeUndefined();

    expect(loggerSpy).toHaveBeenCalled();
    expect(mockChannel.ack).toHaveBeenCalled();
  });
  it("does not fail an execution named by a message from a queue that never carries it", async () => {
    await capturedConsumeHandler!(
      buildDeadMessage({ connectorRunId: "4f8c3f0e-3c1f-4a43-9a0f-111111111111" })
    );
    expect(mockPrisma.connectorRun.updateMany).not.toHaveBeenCalled();

    await capturedConsumeHandler!(
      buildDeadMessage(
        { executionId: "4f8c3f0e-3c1f-4a43-9a0f-222222222222" },
        deathOn("pipeline.connectors")
      )
    );
    expect(mockPrisma.pipelineExecution.findUnique).not.toHaveBeenCalled();
    expect(mockChannel.ack).toHaveBeenCalledTimes(2);
  });

  it("does not fail an execution for a malformed body or an unknown source queue", async () => {
    await capturedConsumeHandler!(buildDeadMessage({ executionId: "not-a-uuid" }));
    await capturedConsumeHandler!(
      buildDeadMessage(
        { executionId: "4f8c3f0e-3c1f-4a43-9a0f-333333333333" },
        deathOn("some.other-queue")
      )
    );
    expect(mockPrisma.pipelineExecution.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not fail an execution when the step attempt in the message belongs to another one", async () => {
    mockPrisma.stepExecution.findUnique.mockResolvedValue({
      executionId: "4f8c3f0e-3c1f-4a43-9a0f-999999999999",
    });
    await capturedConsumeHandler!(
      buildDeadMessage(
        {
          executionId: "4f8c3f0e-3c1f-4a43-9a0f-444444444444",
          stepExecutionId: "4f8c3f0e-3c1f-4a43-9a0f-555555555555",
        },
        deathOn("pipeline.step-results")
      )
    );
    expect(mockPrisma.pipelineExecution.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it("fails the execution for a step message whose attempt belongs to it", async () => {
    const executionId = "4f8c3f0e-3c1f-4a43-9a0f-666666666666";
    mockPrisma.stepExecution.findUnique.mockResolvedValue({ executionId });
    mockPrisma.pipelineExecution.findUnique.mockResolvedValue({
      id: executionId,
      pipelineId: "pipeline-1",
      status: PipelineExecutionStatus.AWAITING_STEP,
      pipeline: { id: "pipeline-1", name: "Pipeline", config: {} },
    });
    await capturedConsumeHandler!(
      buildDeadMessage(
        { executionId, stepExecutionId: "4f8c3f0e-3c1f-4a43-9a0f-777777777777" },
        deathOn("pipeline.step-results")
      )
    );
    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });
});
