import { Prisma } from "@db/client";
import { apiDb } from "@/services/api/utils/db.ts";
import { findPipelineLoop } from "@/services/api/utils/pipeline/graph.ts";
import { badRequest, conflict, notFound } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import type {
  CreateGroupBody,
  ListGroupsQuery,
  UpdateGroupBody,
} from "@/services/api/modules/groups/model.ts";

const pipelineRef = { select: { id: true, name: true, isActive: true } } as const;

const groupInclude = {
  members: { select: { pipelineId: true, pipeline: pipelineRef } },
  targetConnectors: { select: { id: true, name: true, sourcePipelineId: true } },
  otherwiseConnectors: { select: { id: true, name: true, sourcePipelineId: true } },
} as const;

const groupNotFound = () => notFound("Parallel group not found", ApiErrorCode.GROUP_NOT_FOUND);

function isPrismaError(err: unknown, code: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;
}

/** Groups of pipelines a connector starts at once. */
export class GroupService {
  async listGroups(query: ListGroupsQuery) {
    return apiDb.pipelineGroup.findMany({
      where: query.workflowId ? { workflowId: query.workflowId } : undefined,
      include: groupInclude,
      orderBy: { createdAt: "asc" },
    });
  }

  async getGroup(id: string) {
    const group = await apiDb.pipelineGroup.findUnique({ where: { id }, include: groupInclude });
    if (!group) throw groupNotFound();
    return group;
  }

  async createGroup(body: CreateGroupBody) {
    await this.assertMembers(body.workflowId, body.pipelineIds);
    try {
      const created = await apiDb.pipelineGroup.create({
        data: {
          name: body.name,
          description: body.description,
          workflowId: body.workflowId,
          members: { create: body.pipelineIds.map((pipelineId) => ({ pipelineId })) },
        },
      });
      return this.getGroup(created.id);
    } catch (err) {
      if (isPrismaError(err, "P2002")) throw this.duplicateName();
      throw err;
    }
  }

  async updateGroup(id: string, body: UpdateGroupBody) {
    const existing = await this.getGroup(id);
    if (body.pipelineIds) {
      await this.assertMembers(existing.workflowId, body.pipelineIds);
      // Connectors that start this group now start the new members: no loops allowed
      for (const connector of [...existing.targetConnectors, ...existing.otherwiseConnectors]) {
        const loop = await findPipelineLoop(
          apiDb,
          body.pipelineIds.map((targetPipelineId) => ({
            sourcePipelineId: connector.sourcePipelineId,
            targetPipelineId,
          })),
          { connectorId: connector.id }
        );
        if (loop) {
          throw conflict(
            `Connector "${connector.name}" would create a loop: ${loop.path}`,
            ApiErrorCode.CONNECTOR_CREATES_CYCLE,
            { pipelineIds: loop.pipelineIds }
          );
        }
      }
    }
    try {
      await apiDb.$transaction(async (tx) => {
        await tx.pipelineGroup.update({
          where: { id },
          data: { name: body.name, description: body.description },
        });
        if (body.pipelineIds) {
          await tx.pipelineGroupMember.deleteMany({ where: { groupId: id } });
          await tx.pipelineGroupMember.createMany({
            data: body.pipelineIds.map((pipelineId) => ({ groupId: id, pipelineId })),
          });
        }
      });
    } catch (err) {
      if (isPrismaError(err, "P2002")) throw this.duplicateName();
      throw err;
    }
    return this.getGroup(id);
  }

  /** Refused while a connector starts the group. */
  async deleteGroup(id: string) {
    const group = await this.getGroup(id);
    const usedBy = [...group.targetConnectors, ...group.otherwiseConnectors][0];
    if (usedBy) {
      throw conflict(
        `The connector "${usedBy.name}" starts this group; change or delete that connector first`,
        ApiErrorCode.GROUP_IN_USE
      );
    }
    return apiDb.pipelineGroup.delete({ where: { id } });
  }

  /** Every member must be a pipeline of the group's workflow. */
  private async assertMembers(workflowId: string, pipelineIds: string[]) {
    const workflow = await apiDb.workflow.findUnique({
      where: { id: workflowId },
      select: { id: true },
    });
    if (!workflow) {
      throw notFound("Workflow not found", ApiErrorCode.WORKFLOW_NOT_FOUND);
    }
    const members = await apiDb.pipeline.count({ where: { id: { in: pipelineIds }, workflowId } });
    if (members !== pipelineIds.length) {
      throw badRequest(
        "Every pipeline of a parallel group must be in its workflow",
        ApiErrorCode.GROUP_INVALID
      );
    }
  }

  private duplicateName() {
    return conflict(
      "This workflow already has a parallel group with that name",
      ApiErrorCode.GROUP_INVALID
    );
  }
}
