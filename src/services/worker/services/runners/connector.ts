import {
  ConnectorCheckErrorPolicy,
  ConnectorRunStatus,
  LogLevel,
  Prisma,
  type PrismaClient,
} from "@db/client";
import { logger } from "@/shared/utils";
import { ruleMatches } from "@/shared/pipeline/rules.ts";
import {
  groupMembersSelect,
  pathPipelineIds,
  MAX_CONNECTOR_CHAIN_DEPTH,
  resolveInputMapping,
  type ConnectorInputMapping,
} from "@/shared/pipeline/connectors.ts";
import { startExecution } from "@/shared/pipeline/startExecution.ts";
import type { OutboxTx } from "@/shared/pipeline/outbox.ts";
import {
  connectorCheckSchema,
  runConnectorCheck,
  type ConnectorCheckResult,
} from "@/shared/pipeline/connectorCheck.ts";
import type { RunPeriodRange } from "@/shared/pipeline/runPeriod.ts";

export interface ConnectorEvaluatorDeps {
  prisma: PrismaClient;
  /** Answers a connector's check; replaced in tests */
  runCheck?: typeof runConnectorCheck;
}

/** The workflow run's fixed range, if it was started for one. */
function runPeriodOf(period: unknown): RunPeriodRange | null {
  const p = period as Partial<RunPeriodRange> | null | undefined;
  return p &&
    (p.periodType === "WEEKLY" || p.periodType === "MONTHLY") &&
    typeof p.start === "string" &&
    typeof p.end === "string"
    ? { periodType: p.periodType, start: p.start, end: p.end }
    : null;
}

function describeCheck(result: ConnectorCheckResult): string {
  return `${result.completeness}% of the values are in DHIS2 (${result.found} of ${result.expected}; needs ${result.minCompleteness}%)`;
}

type EndedStatus = Exclude<
  ConnectorRunStatus,
  typeof ConnectorRunStatus.WAITING | typeof ConnectorRunStatus.AWAITING_APPROVAL
>;

// ============================================================
// Connector evaluator
// Consumes pipeline.connectors: one message per connector run, delivered once its
// delay is up. Decides whether the connector fires, and if so starts the target
// pipeline in the same transaction that records the decision.
// ============================================================

export class ConnectorEvaluator {
  constructor(private deps: ConnectorEvaluatorDeps) {}

  async handle(connectorRunId: string): Promise<void> {
    const { prisma } = this.deps;
    const run = await prisma.connectorRun.findUnique({
      where: { id: connectorRunId },
      include: {
        connector: {
          include: { targetGroup: groupMembersSelect, otherwiseGroup: groupMembersSelect },
        },
        sourceExecution: {
          select: {
            id: true,
            context: true,
            chainDepth: true,
            workflowRun: { select: { id: true, workflowId: true, period: true } },
          },
        },
      },
    });

    if (!run) {
      logger.warn(`[connector-evaluator] Connector run not found, skipping: ${connectorRunId}`);
      return;
    }
    // Duplicate delivery, or cancelled meanwhile
    if (run.status !== ConnectorRunStatus.WAITING) {
      logger.info(
        `[connector-evaluator] Connector run already ${run.status.toLowerCase()}, skipping: ${connectorRunId}`
      );
      return;
    }

    const { connector, sourceExecution } = run;
    const sourceContext = (sourceExecution.context ?? {}) as Record<string, unknown>;

    if (!connector.isActive) {
      await this.end(prisma, run, ConnectorRunStatus.CANCELLED, "Connector was deactivated");
      return;
    }

    if (connector.requiresApproval && !run.decidedAt) {
      await this.awaitApproval(prisma, run);
      return;
    }

    // The check first: it asks DHIS2, so it runs outside any transaction
    let checkMet = true;
    let checkResult: Prisma.InputJsonValue | undefined;
    let checkNote: string | undefined;
    if (connector.check !== null && connector.check !== undefined) {
      try {
        const parsed = connectorCheckSchema.safeParse(connector.check);
        if (!parsed.success) {
          throw new Error(`the check is not valid: ${parsed.error.issues[0]?.message ?? ""}`);
        }
        const result = await (this.deps.runCheck ?? runConnectorCheck)(parsed.data, {
          runPeriod: runPeriodOf(sourceExecution.workflowRun?.period),
        });
        checkMet = result.met;
        checkResult = result;
        checkNote = `Check ${result.met ? "met" : "not met"}: ${describeCheck(result)}`;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        checkResult = { error: message };
        if (connector.onCheckError === ConnectorCheckErrorPolicy.FAIL) {
          await this.end(
            prisma,
            run,
            ConnectorRunStatus.FAILED,
            `Check could not run: ${message}`,
            checkResult
          );
          return;
        }
        checkMet = connector.onCheckError === ConnectorCheckErrorPolicy.TARGET;
        checkNote = `Check could not run (${message}); following the ${
          checkMet ? "yes" : "no"
        } path`;
      }
    }

    let matched: boolean;
    try {
      matched =
        checkMet &&
        ruleMatches(connector.condition, {
          context: sourceContext,
          status: run.sourceStatus,
        });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.end(
        prisma,
        run,
        ConnectorRunStatus.FAILED,
        `Rule could not be evaluated: ${message}`,
        checkResult
      );
      return;
    }
    // Not met: start the otherwise pipeline if there is one, else stop here
    const startedOtherwise = !matched;
    // A path is one pipeline or every pipeline of a parallel group
    const pipelineIds = matched
      ? pathPipelineIds(connector.targetPipelineId, connector.targetGroup)
      : pathPipelineIds(connector.otherwisePipelineId, connector.otherwiseGroup);
    if (pipelineIds.length === 0) {
      await this.end(
        prisma,
        run,
        ConnectorRunStatus.NOT_MET,
        checkNote && !checkMet ? checkNote : "Rule not met",
        checkResult
      );
      return;
    }

    const chainDepth = sourceExecution.chainDepth + 1;
    if (chainDepth > MAX_CONNECTOR_CHAIN_DEPTH) {
      await this.end(
        prisma,
        run,
        ConnectorRunStatus.FAILED,
        `Chain of connectors is longer than ${MAX_CONNECTOR_CHAIN_DEPTH}; not starting the target pipeline`
      );
      return;
    }

    const input = resolveInputMapping(
      connector.inputMapping as ConnectorInputMapping,
      sourceContext
    );

    await prisma.$transaction(async (tx) => {
      // Claim the run; a concurrent evaluator blocks on this row and then finds it taken
      const claimed = await tx.connectorRun.updateMany({
        where: { id: run.id, status: ConnectorRunStatus.WAITING },
        data: {
          status: ConnectorRunStatus.FIRED,
          startedOtherwise,
          evaluatedAt: new Date(),
          checkResult,
        },
      });
      if (claimed.count === 0) {
        return;
      }
      if (checkNote) {
        await this.logOnSource(
          tx,
          run.sourceExecutionId,
          "INFO",
          `Connector "${connector.name}": ${checkNote}`
        );
      }

      const started: string[] = [];
      const skipped: string[] = [];
      for (const pipelineId of pipelineIds) {
        const result = await startExecution(tx, pipelineId, {
          triggeredBy: "connector",
          context: input,
          chainDepth,
          // A target in the same workflow joins the source's workflow run
          workflowRun: sourceExecution.workflowRun ?? undefined,
        });
        if (result.skipped) {
          skipped.push(result.skipReason ?? "skipped");
        } else {
          started.push(result.executionId);
          await tx.executionLog.create({
            data: {
              executionId: result.executionId,
              level: LogLevel.INFO,
              message: `Started by connector "${connector.name}" from execution ${run.sourceExecutionId}`,
              metadata: { connectorId: connector.id, connectorRunId: run.id },
            },
          });
        }
      }

      if (started.length === 0) {
        const reason = `Target pipeline did not start: ${skipped.join("; ")}`;
        await tx.connectorRun.update({
          where: { id: run.id },
          data: { status: ConnectorRunStatus.SKIPPED, reason },
        });
        await this.logOnSource(
          tx,
          run.sourceExecutionId,
          "WARN",
          `Connector "${connector.name}": ${reason}`
        );
        logger.warn(
          `[connector-evaluator] Connector run skipped connectorRunId=${run.id} reason="${reason}"`
        );
        return;
      }

      await tx.connectorRun.update({
        where: { id: run.id },
        data: {
          targetExecutionId: started[0],
          ...(pipelineIds.length > 1 ? { startedExecutionIds: started } : {}),
          ...(skipped.length > 0 ? { reason: `Some did not start: ${skipped.join("; ")}` } : {}),
        },
      });
      const what =
        started.length > 1 ? `executions ${started.join(", ")}` : `execution ${started[0]}`;
      await this.logOnSource(
        tx,
        run.sourceExecutionId,
        "INFO",
        startedOtherwise
          ? `Connector "${connector.name}": rule not met, started the otherwise ${pipelineIds.length > 1 ? "group" : "pipeline"} (${what})`
          : `Connector "${connector.name}" started ${what}`
      );
      logger.info(
        `[connector-evaluator] Connector fired connectorRunId=${run.id} started=${started.join(",")}`
      );
    });
  }

  /** Park the run until a person approves or stops it through the API. */
  private async awaitApproval(
    prisma: PrismaClient,
    run: { id: string; sourceExecutionId: string; connector: { name: string } }
  ): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const parked = await tx.connectorRun.updateMany({
        where: { id: run.id, status: ConnectorRunStatus.WAITING },
        data: { status: ConnectorRunStatus.AWAITING_APPROVAL, awaitingApprovalSince: new Date() },
      });
      if (parked.count === 0) return;
      await this.logOnSource(
        tx,
        run.sourceExecutionId,
        "INFO",
        `Connector "${run.connector.name}" is waiting for approval`
      );
    });
    logger.info(`[connector-evaluator] Connector run awaiting approval connectorRunId=${run.id}`);
  }

  private async end(
    prisma: PrismaClient,
    run: { id: string; sourceExecutionId: string; connector: { name: string } },
    status: EndedStatus,
    reason: string,
    checkResult?: Prisma.InputJsonValue
  ): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const updated = await tx.connectorRun.updateMany({
        where: { id: run.id, status: ConnectorRunStatus.WAITING },
        data: { status, reason, evaluatedAt: new Date(), checkResult },
      });
      if (updated.count === 0) return;
      await this.logOnSource(
        tx,
        run.sourceExecutionId,
        status === ConnectorRunStatus.FAILED ? "WARN" : "INFO",
        `Connector "${run.connector.name}": ${reason}`
      );
    });
    logger.info(
      `[connector-evaluator] Connector run ended connectorRunId=${run.id} status=${status} reason="${reason}"`
    );
  }

  private async logOnSource(
    tx: OutboxTx,
    executionId: string,
    level: "INFO" | "WARN",
    message: string
  ): Promise<void> {
    await tx.executionLog.create({
      data: { executionId, level: level as LogLevel, message, metadata: {} },
    });
  }
}
