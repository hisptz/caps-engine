import {
  ConnectorRunStatus,
  LogLevel,
  MergeRunStatus,
  PipelineExecutionStatus,
  PrismaClient,
} from "@db/client";
import type { Channel, ConsumeMessage } from "amqplib";
import { logger } from "@/shared/utils";
import type { InputJsonValue } from "@prisma/client/runtime/client";
import { QUEUES } from "@/services/worker/constants/monitor.ts";
import { notifyPipelineFailure } from "@/services/worker/utils/notifications.ts";
import { finishExecution } from "@/shared/pipeline/finishExecution.ts";
import {
  connectorQueueMessageSchema,
  pipelineJobMessageSchema,
  stepJobMessageSchema,
  stepResultMessageSchema,
} from "@/shared/pipeline/messages.ts";

// ============================================================
// Dead message metadata
// RabbitMQ adds x-death headers to every dead-lettered message
// ============================================================

interface XDeath {
  queue: string;
  reason: "rejected" | "expired" | "maxlen";
  time: { value: number };
  count: number;
  "routing-keys": string[];
  exchange: string;
}

interface DeadMessageHeaders {
  "x-death"?: XDeath[];
  "x-first-death-queue"?: string;
  "x-first-death-reason"?: string;
}

type DeadMessageTarget =
  | { kind: "execution"; executionId: string }
  | { kind: "connector-run"; id: string; executionId?: undefined }
  | { kind: "merge-run"; id: string; executionId?: undefined }
  | { kind: "none"; why: string; executionId?: undefined };

// ============================================================
// Dead letter monitor
// ============================================================

export class DlxMonitor {
  constructor(
    private prisma: PrismaClient,
    private channel: Channel
  ) {}

  async start(): Promise<void> {
    await this.channel.consume(
      QUEUES.DEAD_LETTERS,
      // eslint-disable-next-line @typescript-eslint/no-misused-promises
      async (msg) => {
        if (!msg) return;

        try {
          await this.handleDeadMessage(msg);
          // Always ack — we've logged and handled it.
          // Nacking here would cause an infinite loop back into the DLX.
          this.channel.ack(msg);
        } catch (err) {
          logger.error("[dlx-monitor] Error handling dead message:", err);
          // Still ack to avoid the infinite loop — the error is logged above
          this.channel.ack(msg);
        }
      },
      { noAck: false }
    );

    logger.info(`[dlx-monitor] Watching: ${QUEUES.DEAD_LETTERS}`);
  }

  private async handleDeadMessage(msg: ConsumeMessage): Promise<void> {
    const headers = msg.properties.headers as DeadMessageHeaders;
    const xDeath = headers["x-death"]?.[0];
    const sourceQueue = xDeath?.queue ?? headers["x-first-death-queue"] ?? "unknown";
    const reason = xDeath?.reason ?? headers["x-first-death-reason"] ?? "unknown";

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(msg.content.toString()) as Record<string, unknown>;
    } catch {
      logger.error("[dlx-monitor] Could not parse dead message body:", msg.content.toString());
      return;
    }

    logger.warn("[dlx-monitor] Dead message received", {
      sourceQueue,
      reason,
      body,
    });

    // Act only on what the message's own queue carries, and only when its ids agree with the
    // database: a malformed or foreign message must not fail an unrelated execution.
    const target = await this.resolveDeadMessageTarget(sourceQueue, body);
    const executionId = target.executionId;

    if (target.kind === "execution" && executionId) {
      await this.markExecutionFailed(executionId, sourceQueue, reason);
    }
    if (target.kind === "connector-run") {
      await this.markConnectorRunFailed(target.id, sourceQueue, reason);
    }
    if (target.kind === "merge-run") {
      await this.markMergeRunFailed(target.id, sourceQueue, reason);
    }
    if (target.kind === "none") {
      logger.warn(`[dlx-monitor] Dead message changes nothing (${target.why}) from ${sourceQueue}`);
    }

    // Store the dead message for inspection
    await this.logDeadMessage({
      executionId: executionId ?? null,
      sourceQueue,
      reason,
      body,
      xDeath,
    });
  }

  private async resolveDeadMessageTarget(
    sourceQueue: string,
    body: Record<string, unknown>
  ): Promise<DeadMessageTarget> {
    if (sourceQueue === QUEUES.PIPELINE_EXECUTIONS) {
      const parsed = pipelineJobMessageSchema.safeParse(body);
      if (!parsed.success) return { kind: "none", why: "not a pipeline job message" };
      return { kind: "execution", executionId: parsed.data.executionId };
    }

    if (sourceQueue === QUEUES.STEP_RESULTS || QUEUES.STEP.includes(sourceQueue)) {
      const schema =
        sourceQueue === QUEUES.STEP_RESULTS ? stepResultMessageSchema : stepJobMessageSchema;
      const parsed = schema.safeParse(body);
      if (!parsed.success) return { kind: "none", why: "not a step message" };
      const { executionId, stepExecutionId } = parsed.data;
      const attempt = await this.prisma.stepExecution.findUnique({
        where: { id: stepExecutionId },
        select: { executionId: true },
      });
      if (attempt?.executionId !== executionId) {
        return {
          kind: "none",
          why: "its step attempt does not belong to the execution it names",
        };
      }
      return { kind: "execution", executionId };
    }

    if (sourceQueue === QUEUES.PIPELINE_CONNECTORS) {
      const parsed = connectorQueueMessageSchema.safeParse(body);
      if (!parsed.success) return { kind: "none", why: "not a connector or merge message" };
      return "mergeRunId" in parsed.data
        ? { kind: "merge-run", id: parsed.data.mergeRunId }
        : { kind: "connector-run", id: parsed.data.connectorRunId };
    }

    return { kind: "none", why: "unknown source queue" };
  }

  private async markMergeRunFailed(
    mergeRunId: string,
    sourceQueue: string,
    reason: string
  ): Promise<void> {
    try {
      await this.prisma.mergeRun.updateMany({
        where: { id: mergeRunId, status: MergeRunStatus.WAITING },
        data: {
          status: MergeRunStatus.FAILED,
          evaluatedAt: new Date(),
          reason: `Message dead-lettered from ${sourceQueue} (${reason})`,
        },
      });
      logger.error(`[dlx-monitor] Marked merge run FAILED: ${mergeRunId} (from ${sourceQueue})`);
    } catch (err) {
      logger.error(`[dlx-monitor] Failed to mark merge run as failed: ${mergeRunId}`, err);
    }
  }

  // A connector run whose message died would otherwise stay WAITING forever
  private async markConnectorRunFailed(
    connectorRunId: string,
    sourceQueue: string,
    reason: string
  ): Promise<void> {
    try {
      await this.prisma.connectorRun.updateMany({
        where: { id: connectorRunId, status: ConnectorRunStatus.WAITING },
        data: {
          status: ConnectorRunStatus.FAILED,
          evaluatedAt: new Date(),
          reason: `Message dead-lettered from ${sourceQueue} (${reason})`,
        },
      });
      logger.error(
        `[dlx-monitor] Marked connector run FAILED: ${connectorRunId} (from ${sourceQueue})`
      );
    } catch (err) {
      logger.error(`[dlx-monitor] Failed to mark connector run as failed: ${connectorRunId}`, err);
    }
  }

  // Mark the pipeline execution as FAILED so the monitoring
  // UI reflects reality — the pipeline is not stuck in AWAITING_STEP
  private async markExecutionFailed(
    executionId: string,
    sourceQueue: string,
    reason: string
  ): Promise<void> {
    try {
      const execution = await this.prisma.pipelineExecution.findUnique({
        where: { id: executionId },
        include: { pipeline: { select: { id: true, name: true, config: true } } },
      });

      if (!execution) return;

      // Only update if still in an active state — don't overwrite
      // a COMPLETED execution if somehow a stale message arrives
      const activeStatuses: PipelineExecutionStatus[] = [
        PipelineExecutionStatus.PENDING,
        PipelineExecutionStatus.RUNNING,
        PipelineExecutionStatus.AWAITING_STEP,
      ];

      if (!activeStatuses.includes(execution.status)) return;

      await this.prisma.$transaction((tx) =>
        finishExecution(tx, {
          executionId,
          pipelineId: execution.pipelineId,
          status: PipelineExecutionStatus.FAILED,
        })
      );

      await this.prisma.executionLog.create({
        data: {
          executionId,
          level: LogLevel.ERROR,
          message: `Pipeline failed: message dead-lettered from ${sourceQueue}`,
          metadata: { sourceQueue, reason, deadLetteredAt: new Date().toISOString() },
        },
      });

      logger.error(
        `[dlx-monitor] Marked execution FAILED: ${executionId} (from ${sourceQueue}, reason: ${reason})`
      );

      await notifyPipelineFailure({
        pipeline: execution.pipeline,
        executionId,
        errorMessage: `Message dead-lettered from ${sourceQueue} (${reason})`,
      });
    } catch (err) {
      logger.error("[dlx-monitor] Failed to update execution status:", err);
    }
  }

  // Write a structured record of the dead message for inspection
  private async logDeadMessage(details: {
    executionId: string | null;
    sourceQueue: string;
    reason: string;
    body: Record<string, unknown>;
    xDeath?: XDeath;
  }): Promise<void> {
    // For now we log to execution_logs if we have an executionId.
    if (!details.executionId) {
      logger.warn("[dlx-monitor] Dead message with no executionId:", details);
      return;
    }

    const execution = await this.prisma.pipelineExecution.findUnique({
      where: { id: details.executionId },
      select: { id: true },
    });

    if (!execution) {
      logger.warn(
        `[dlx-monitor] Dead message for deleted execution ${details.executionId}:`,
        details
      );
      return;
    }

    await this.prisma.executionLog.create({
      data: {
        executionId: details.executionId,
        level: LogLevel.ERROR,
        message: "Dead letter received",
        metadata: {
          sourceQueue: details.sourceQueue,
          reason: details.reason,
          messageBody: details.body,
          deathCount: details.xDeath?.count ?? 1,
          deadLetteredAt: new Date().toISOString(),
        } as InputJsonValue,
      },
    });
  }
}
