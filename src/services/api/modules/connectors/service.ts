import { ConnectorRunStatus, Prisma } from "@db/client";
import { apiDb } from "@/services/api/utils/db.ts";
import { badRequest, conflict, notFound } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import {
  connectorStartIds,
  groupMembersSelect,
  type ConnectorEdge,
} from "@/shared/pipeline/connectors.ts";
import { enqueueOutboxMessage } from "@/shared/pipeline/outbox.ts";
import { QUEUES } from "@/services/worker/constants/monitor.ts";
import type { ConnectorJobMessage } from "@/shared/pipeline/finishExecution.ts";
import { findPipelineLoop } from "@/services/api/utils/pipeline/graph.ts";
import type {
  ConnectorRunDecisionBody,
  CreateConnectorBody,
  ListConnectorRunsQuery,
  ListConnectorsQuery,
  UpdateConnectorBody,
} from "@/services/api/modules/connectors/model.ts";

const UNDECIDED_RUN_STATUSES: ConnectorRunStatus[] = [
  ConnectorRunStatus.WAITING,
  ConnectorRunStatus.AWAITING_APPROVAL,
];

function isPrismaNotFound(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025";
}

const pipelineRef = { select: { id: true, name: true, isActive: true } } as const;

const groupRef = {
  select: {
    id: true,
    name: true,
    members: { select: { pipeline: pipelineRef } },
  },
} as const;

const connectorInclude = {
  sourcePipeline: pipelineRef,
  targetPipeline: pipelineRef,
  otherwisePipeline: pipelineRef,
  targetGroup: groupRef,
  otherwiseGroup: groupRef,
  _count: { select: { runs: true } },
  runs: {
    orderBy: { createdAt: "desc" },
    take: 1,
    select: {
      id: true,
      status: true,
      startedOtherwise: true,
      reason: true,
      checkAt: true,
      evaluatedAt: true,
      createdAt: true,
      targetExecution: { select: { id: true, status: true } },
    },
  },
} as const;

/** Where a connector goes: one pipeline or group for "yes", at most one for "no". */
type ConnectorPathIds = {
  targetPipelineId: string | null;
  targetGroupId: string | null;
  otherwisePipelineId: string | null;
  otherwiseGroupId: string | null;
};

/** Paths must be unambiguous, and a "no" path needs a rule or check to decide on. */
function assertPathsValid(paths: ConnectorPathIds & { condition: unknown; check: unknown }) {
  if (Boolean(paths.targetPipelineId) === Boolean(paths.targetGroupId)) {
    throw badRequest(
      "A connector starts either one pipeline or one parallel group",
      ApiErrorCode.CONNECTOR_TARGET_INVALID
    );
  }
  if (paths.otherwisePipelineId && paths.otherwiseGroupId) {
    throw badRequest(
      "The otherwise path starts either one pipeline or one parallel group",
      ApiErrorCode.CONNECTOR_OTHERWISE_INVALID
    );
  }
  if (!paths.otherwisePipelineId && !paths.otherwiseGroupId) return;
  if (
    (paths.otherwisePipelineId && paths.otherwisePipelineId === paths.targetPipelineId) ||
    (paths.otherwiseGroupId && paths.otherwiseGroupId === paths.targetGroupId)
  ) {
    throw badRequest(
      "The otherwise pipeline must differ from the target pipeline",
      ApiErrorCode.CONNECTOR_OTHERWISE_INVALID
    );
  }
  const hasRule = paths.condition !== null && paths.condition !== undefined;
  const hasCheck = paths.check !== null && paths.check !== undefined;
  if (!hasRule && !hasCheck) {
    throw badRequest(
      "An otherwise pipeline needs a condition or a check; without one the target always starts",
      ApiErrorCode.CONNECTOR_OTHERWISE_INVALID
    );
  }
}

/** A null rule or check is stored as SQL NULL; undefined leaves the column untouched. */
function toJsonInput(condition: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
  if (condition === undefined) return undefined;
  if (condition === null) return Prisma.DbNull;
  return condition as Prisma.InputJsonValue;
}

export class ConnectorService {
  async listConnectors(query: ListConnectorsQuery) {
    return apiDb.pipelineConnector.findMany({
      where: query.pipelineId
        ? {
            OR: [
              { sourcePipelineId: query.pipelineId },
              { targetPipelineId: query.pipelineId },
              { otherwisePipelineId: query.pipelineId },
              { targetGroup: { members: { some: { pipelineId: query.pipelineId } } } },
              { otherwiseGroup: { members: { some: { pipelineId: query.pipelineId } } } },
            ],
          }
        : undefined,
      include: connectorInclude,
      orderBy: { createdAt: "asc" },
    });
  }

  async getConnector(id: string) {
    const connector = await apiDb.pipelineConnector.findUnique({
      where: { id },
      include: connectorInclude,
    });
    if (!connector) {
      throw notFound("Connector not found", ApiErrorCode.CONNECTOR_NOT_FOUND);
    }
    return connector;
  }

  async createConnector(body: CreateConnectorBody) {
    const paths: ConnectorPathIds = {
      targetPipelineId: body.targetPipelineId ?? null,
      targetGroupId: body.targetGroupId ?? null,
      otherwisePipelineId: body.otherwisePipelineId ?? null,
      otherwiseGroupId: body.otherwiseGroupId ?? null,
    };
    assertPathsValid({ ...paths, condition: body.condition, check: body.check });
    const edges = await this.resolveEdges(body.sourcePipelineId, paths);
    if (body.isActive) {
      await this.assertNoCycle(edges);
    }

    return apiDb.pipelineConnector.create({
      data: {
        name: body.name,
        description: body.description,
        sourcePipelineId: body.sourcePipelineId,
        ...paths,
        on: body.on,
        condition: toJsonInput(body.condition),
        check: toJsonInput(body.check),
        onCheckError: body.onCheckError,
        inputMapping: body.inputMapping,
        delayMinutes: body.delayMinutes,
        requiresApproval: body.requiresApproval,
        isActive: body.isActive,
      },
      include: connectorInclude,
    });
  }

  async updateConnector(id: string, body: UpdateConnectorBody) {
    const existing = await this.getConnector(id);
    const pick = <K extends keyof ConnectorPathIds>(key: K) =>
      body[key] === undefined ? existing[key] : body[key];
    // Choosing a pipeline clears the group on that path, and the other way round
    const target =
      body.targetPipelineId || body.targetGroupId
        ? {
            targetPipelineId: body.targetPipelineId ?? null,
            targetGroupId: body.targetGroupId ?? null,
          }
        : { targetPipelineId: pick("targetPipelineId"), targetGroupId: pick("targetGroupId") };
    const otherwise =
      body.otherwisePipelineId || body.otherwiseGroupId
        ? {
            otherwisePipelineId: body.otherwisePipelineId ?? null,
            otherwiseGroupId: body.otherwiseGroupId ?? null,
          }
        : {
            otherwisePipelineId: pick("otherwisePipelineId"),
            otherwiseGroupId: pick("otherwiseGroupId"),
          };
    const paths: ConnectorPathIds = { ...target, ...otherwise };
    const isActive = body.isActive ?? existing.isActive;
    assertPathsValid({
      ...paths,
      condition: body.condition === undefined ? existing.condition : body.condition,
      check: body.check === undefined ? existing.check : body.check,
    });

    const edges = await this.resolveEdges(existing.sourcePipelineId, paths);
    // Re-check only when the graph of active connectors actually changes
    const graphChanges =
      (Object.keys(paths) as (keyof ConnectorPathIds)[]).some(
        (key) => paths[key] !== existing[key]
      ) ||
      (isActive && !existing.isActive);
    if (isActive && graphChanges) {
      await this.assertNoCycle(edges, id);
    }

    try {
      return await apiDb.pipelineConnector.update({
        where: { id },
        data: {
          name: body.name,
          description: body.description,
          ...paths,
          on: body.on,
          condition: toJsonInput(body.condition),
          check: toJsonInput(body.check),
          onCheckError: body.onCheckError,
          inputMapping: body.inputMapping,
          delayMinutes: body.delayMinutes,
          requiresApproval: body.requiresApproval,
          isActive: body.isActive,
        },
        include: connectorInclude,
      });
    } catch (err) {
      if (isPrismaNotFound(err)) {
        throw notFound("Connector not found", ApiErrorCode.CONNECTOR_NOT_FOUND);
      }
      throw err;
    }
  }

  async deleteConnector(id: string) {
    try {
      return await apiDb.pipelineConnector.delete({ where: { id } });
    } catch (err) {
      if (isPrismaNotFound(err)) {
        throw notFound("Connector not found", ApiErrorCode.CONNECTOR_NOT_FOUND);
      }
      throw err;
    }
  }

  async listConnectorRuns(connectorId: string, query: ListConnectorRunsQuery) {
    await this.getConnector(connectorId);
    const where: Prisma.ConnectorRunWhereInput = { connectorId, status: query.status };
    const [items, total] = await Promise.all([
      apiDb.connectorRun.findMany({
        where,
        include: {
          sourceExecution: { select: { id: true, status: true, finishedAt: true } },
          targetExecution: { select: { id: true, status: true, createdAt: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      apiDb.connectorRun.count({ where }),
    ]);
    return {
      items,
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        pages: Math.ceil(total / query.pageSize),
      },
    };
  }

  /** Stop a connector run that has not been decided yet (in its delay, or waiting for approval). */
  async cancelConnectorRun(id: string) {
    const run = await apiDb.connectorRun.findUnique({ where: { id }, select: { status: true } });
    if (!run) {
      throw notFound("Connector run not found", ApiErrorCode.CONNECTOR_RUN_NOT_FOUND);
    }
    const updated = await apiDb.connectorRun.updateMany({
      where: { id, status: { in: UNDECIDED_RUN_STATUSES } },
      data: {
        status: ConnectorRunStatus.CANCELLED,
        reason: "Cancelled via API",
        evaluatedAt: new Date(),
      },
    });
    if (updated.count === 0) {
      throw conflict(
        `Connector run is already ${run.status.toLowerCase()}`,
        ApiErrorCode.CONNECTOR_RUN_INVALID_STATE
      );
    }
    return { connectorRunId: id, status: ConnectorRunStatus.CANCELLED };
  }

  async approveConnectorRun(id: string, body: ConnectorRunDecisionBody) {
    const now = new Date();
    const approved = await apiDb.$transaction(async (tx) => {
      const updated = await tx.connectorRun.updateMany({
        where: { id, status: ConnectorRunStatus.AWAITING_APPROVAL },
        data: {
          status: ConnectorRunStatus.WAITING,
          checkAt: now,
          decidedAt: now,
          decidedBy: body.decidedBy ?? null,
          decisionNote: body.note ?? null,
        },
      });
      if (updated.count === 0) return false;
      const run = await tx.connectorRun.findUniqueOrThrow({
        where: { id },
        select: { sourceExecutionId: true, connector: { select: { name: true } } },
      });
      await tx.executionLog.create({
        data: {
          executionId: run.sourceExecutionId,
          level: "INFO",
          message: `Connector "${run.connector.name}" approved${body.decidedBy ? ` by ${body.decidedBy}` : ""}${body.note ? `: ${body.note}` : ""}`,
          metadata: { connectorRunId: id },
        },
      });
      await enqueueOutboxMessage(tx, {
        destination: QUEUES.PIPELINE_CONNECTORS,
        availableAt: now,
        payload: { connectorRunId: id } satisfies ConnectorJobMessage,
      });
      return true;
    });
    if (!approved) await this.throwNotAwaitingApproval(id);
    return { connectorRunId: id, status: ConnectorRunStatus.WAITING };
  }

  /** Stop a run waiting for approval: nothing is started, on either path. */
  async rejectConnectorRun(id: string, body: ConnectorRunDecisionBody) {
    const now = new Date();
    const reason = `Stopped${body.decidedBy ? ` by ${body.decidedBy}` : ""}${body.note ? `: ${body.note}` : ""}`;
    const rejected = await apiDb.$transaction(async (tx) => {
      const updated = await tx.connectorRun.updateMany({
        where: { id, status: ConnectorRunStatus.AWAITING_APPROVAL },
        data: {
          status: ConnectorRunStatus.REJECTED,
          reason,
          evaluatedAt: now,
          decidedAt: now,
          decidedBy: body.decidedBy ?? null,
          decisionNote: body.note ?? null,
        },
      });
      if (updated.count === 0) return false;
      const run = await tx.connectorRun.findUniqueOrThrow({
        where: { id },
        select: { sourceExecutionId: true, connector: { select: { name: true } } },
      });
      await tx.executionLog.create({
        data: {
          executionId: run.sourceExecutionId,
          level: "INFO",
          message: `Connector "${run.connector.name}": ${reason}`,
          metadata: { connectorRunId: id },
        },
      });
      return true;
    });
    if (!rejected) await this.throwNotAwaitingApproval(id);
    return { connectorRunId: id, status: ConnectorRunStatus.REJECTED };
  }

  private async throwNotAwaitingApproval(id: string): Promise<never> {
    const run = await apiDb.connectorRun.findUnique({ where: { id }, select: { status: true } });
    if (!run) {
      throw notFound("Connector run not found", ApiErrorCode.CONNECTOR_RUN_NOT_FOUND);
    }
    throw conflict(
      `Connector run is ${run.status.toLowerCase()}, not waiting for approval`,
      ApiErrorCode.CONNECTOR_RUN_INVALID_STATE
    );
  }

  private async resolveEdges(
    sourcePipelineId: string,
    paths: ConnectorPathIds
  ): Promise<ConnectorEdge[]> {
    await this.assertPipelinesExist(
      [sourcePipelineId, paths.targetPipelineId, paths.otherwisePipelineId].filter(
        (id): id is string => Boolean(id)
      )
    );
    const groupIds = [paths.targetGroupId, paths.otherwiseGroupId].filter((id): id is string =>
      Boolean(id)
    );
    const groups = groupIds.length
      ? await apiDb.pipelineGroup.findMany({
          where: { id: { in: groupIds } },
          select: { id: true, workflowId: true, ...groupMembersSelect.select },
        })
      : [];
    if (groups.length !== new Set(groupIds).size) {
      throw notFound("Parallel group not found", ApiErrorCode.GROUP_NOT_FOUND);
    }
    if (groups.length > 0) {
      const source = await apiDb.pipeline.findUnique({
        where: { id: sourcePipelineId },
        select: { workflowId: true },
      });
      if (groups.some((g) => g.workflowId !== source?.workflowId)) {
        throw badRequest(
          "A connector can only start a parallel group of its own workflow",
          ApiErrorCode.CONNECTOR_TARGET_INVALID
        );
      }
    }
    const groupOf = (id: string | null) => groups.find((g) => g.id === id);
    return connectorStartIds({
      targetPipelineId: paths.targetPipelineId,
      otherwisePipelineId: paths.otherwisePipelineId,
      targetGroup: groupOf(paths.targetGroupId),
      otherwiseGroup: groupOf(paths.otherwiseGroupId),
    }).map((targetPipelineId) => ({ sourcePipelineId, targetPipelineId }));
  }

  private async assertPipelinesExist(ids: string[]) {
    const unique = [...new Set(ids)];
    const found = await apiDb.pipeline.count({ where: { id: { in: unique } } });
    if (found !== unique.length) {
      throw notFound("Pipeline not found", ApiErrorCode.PIPELINE_NOT_FOUND);
    }
  }

  private async assertNoCycle(edges: ConnectorEdge[], excludeConnectorId?: string) {
    const loop = await findPipelineLoop(apiDb, edges, { connectorId: excludeConnectorId });
    if (!loop) return;
    throw conflict(
      `Connector would create a loop: ${loop.path}`,
      ApiErrorCode.CONNECTOR_CREATES_CYCLE,
      { pipelineIds: loop.pipelineIds }
    );
  }
}
