import { Prisma, ProgrammeStatus, BulletinTemplateStatus } from "@db/client";
import { apiDb } from "@/services/api/utils/db.ts";
import {
  assertAdmin,
  assertCan,
  auditFields,
  createdByColumns,
  isUniqueViolation,
  revisionConflict,
  updatedByColumns,
} from "@/services/api/utils/bulletin.ts";
import { badRequest, conflict, notFound, unprocessable } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import { emptyRoles, programmeRolesSchema, type ProgrammeRoles } from "@/shared/bulletin/access.ts";
import {
  findActivationProblems,
  findLinkProblems,
  STATUS_ROLES,
  type LinkedTemplate,
  type ProgrammeShape,
  type Problem,
  type TemplateLink,
} from "@/shared/bulletin/programmeChecks.ts";
import type { TemplateRequires } from "@/shared/bulletin/templateChecks.ts";
import { generateUid } from "@/shared/utils/uid.ts";
import type {
  ActionInput,
  CreateProgrammeBody,
  ListProgrammesQuery,
  ObservedDataInput,
  ProgrammeActionBody,
  TemplateLinkInput,
  UpdateProgrammeBody,
} from "@/services/api/modules/programmes/model.ts";

type Tx = Prisma.TransactionClient;

export const withLinks = { templates: { orderBy: { position: "asc" } } } as const;
type ProgrammeRow = Prisma.ProgrammeGetPayload<{ include: typeof withLinks }>;

/** The stored programme with its lists read back into their API shape */
type Programme = Omit<ProgrammeShape, "roles"> & {
  roles: ProgrammeRoles;
  observedData: ObservedDataInput[];
  actions: ActionInput[];
  templates: TemplateLinkInput[];
};

export function readProgramme(row: ProgrammeRow): Programme {
  return {
    source: row.source,
    roles: programmeRolesSchema.parse(row.roles ?? emptyRoles()),
    predictionSetup: row.predictionSetup as Programme["predictionSetup"],
    observedData: row.observedData as ObservedDataInput[],
    actions: row.actions as ActionInput[],
    templates: row.templates.map((link) => ({
      templateId: link.templateId,
      predictionSetupId: link.predictionSetupId,
      orgUnitLevel: link.orgUnitLevel as TemplateLinkInput["orgUnitLevel"],
      defaultRecipientListId: link.defaultRecipientListId,
      defaultChannels: link.defaultChannels as TemplateLinkInput["defaultChannels"],
    })),
  };
}

function toDto(row: ProgrammeRow) {
  const programme = readProgramme(row);
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    setupStep: row.setupStep,
    source: row.source,
    periodType: row.periodType,
    icon: row.icon,
    roles: programme.roles,
    separateCertifier: row.separateCertifier,
    predictionSetup: programme.predictionSetup,
    templates: programme.templates,
    observedData: programme.observedData,
    actions: programme.actions,
    revision: row.revision,
    ...auditFields(row),
  };
}

/** Rules a programme's own lists must follow, whatever its status. */
function findShapeProblems(programme: Programme): Problem[] {
  const problems: Problem[] = [];
  const duplicates = (values: string[]) => [
    ...new Set(values.filter((value, i) => values.indexOf(value) !== i)),
  ];

  for (const name of duplicates(programme.observedData.map((item) => item.name))) {
    problems.push({ field: "observedData", message: `"${name}" is mapped twice` });
  }
  for (const role of STATUS_ROLES) {
    const count = programme.observedData.filter((item) => item.role === role).length;
    if (programme.source === "CHAP" && count > 0) {
      problems.push({
        field: "observedData",
        message: `A CHAP programme gets ${role} from its prediction setup; remove it`,
      });
    } else if (count > 1) {
      problems.push({ field: "observedData", message: `Map ${role} once` });
    }
  }
  if (programme.source === "ROUTINE" && programme.predictionSetup.length > 0) {
    problems.push({
      field: "predictionSetup",
      message: "A routine programme has no prediction setup",
    });
  }
  for (const id of duplicates(programme.predictionSetup.map((setup) => setup.id))) {
    problems.push({ field: "predictionSetup", message: `Prediction setup ${id} is listed twice` });
  }
  for (const key of duplicates(programme.actions.map((a) => `${a.level}/${a.status}`))) {
    problems.push({ field: "actions", message: `Two actions for ${key}` });
  }
  for (const id of duplicates(programme.templates.map((link) => link.templateId))) {
    problems.push({ field: "templates", message: `Template ${id} is linked twice` });
  }
  return problems;
}

async function loadLinkedTemplates<L extends TemplateLink>(
  tx: Tx,
  links: L[]
): Promise<{ link: L; template: LinkedTemplate }[]> {
  const templates = await tx.bulletinTemplate.findMany({
    where: { id: { in: links.map((link) => link.templateId) } },
    select: { id: true, name: true, status: true, requires: true },
  });
  const byId = new Map(templates.map((t) => [t.id, t]));
  const missing = links.filter((link) => !byId.has(link.templateId)).map((link) => link.templateId);
  if (missing.length > 0) {
    throw unprocessable("Some linked templates do not exist", ApiErrorCode.TEMPLATE_INCOMPATIBLE, {
      problems: missing.map((templateId) => ({
        field: "templates",
        templateId,
        message: `Template ${templateId} does not exist`,
      })),
    });
  }
  return links.map((link) => {
    const template = byId.get(link.templateId)!;
    return {
      link,
      template: { ...template, requires: template.requires as TemplateRequires },
    };
  });
}

async function findProgramme(tx: Tx, id: string): Promise<ProgrammeRow> {
  const row = await tx.programme.findUnique({ where: { id }, include: withLinks });
  if (!row) throw notFound(`No programme ${id}`, ApiErrorCode.NOT_FOUND);
  return row;
}

/** Bumps the revision if it is still the one the write was based on. */
async function claimRevision(tx: Tx, row: { id: string; revision: number }, revision: number) {
  if (row.revision !== revision) throw revisionConflict(row.revision);
  const { count } = await tx.programme.updateMany({
    where: { id: row.id, revision },
    data: { revision: { increment: 1 } },
  });
  if (count === 0) {
    const current = await tx.programme.findUnique({
      where: { id: row.id },
      select: { revision: true },
    });
    throw revisionConflict(current?.revision ?? revision);
  }
}

const transitionError = (status: ProgrammeStatus, action: string) =>
  conflict(`A programme that is ${status} cannot be ${action}`, ApiErrorCode.INVALID_TRANSITION, {
    status,
  });

export class ProgrammeService {
  async listProgrammes(query: ListProgrammesQuery) {
    const where = query.status ? { status: query.status } : {};
    const [rows, total] = await Promise.all([
      apiDb.programme.findMany({
        where,
        include: withLinks,
        orderBy: { name: "asc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      apiDb.programme.count({ where }),
    ]);
    return {
      items: rows.map(toDto),
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        pages: Math.ceil(total / query.pageSize),
      },
    };
  }

  async getProgramme(id: string) {
    return toDto(await findProgramme(apiDb, id));
  }

  /** Step 1 (Basics). Returns `created: false` with the stored programme when the ID is taken. */
  async createProgramme(body: CreateProgrammeBody) {
    assertAdmin(body.actor, "createProgramme");
    if (body.id) {
      const existing = await apiDb.programme.findUnique({
        where: { id: body.id },
        include: withLinks,
      });
      if (existing) return { created: false, programme: toDto(existing) };
    }
    if (body.source === "CHAP" && body.periodType) {
      throw badRequest(
        "A CHAP programme uses its prediction setup's period type",
        ApiErrorCode.VALIDATION_ERROR,
        {
          problems: [{ field: "periodType", message: "Leave it empty for a CHAP programme" }],
        }
      );
    }
    try {
      const row = await apiDb.programme.create({
        data: {
          id: body.id ?? generateUid(),
          name: body.name,
          source: body.source,
          status: ProgrammeStatus.SETUP,
          setupStep: 1,
          periodType: body.periodType ?? null,
          icon: body.icon ?? null,
          roles: body.roles ?? emptyRoles(),
          separateCertifier: body.separateCertifier ?? true,
          ...createdByColumns(body.actor),
        },
        include: withLinks,
      });
      return { created: true, programme: toDto(row) };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw conflict(
          `A programme named "${body.name}" already exists`,
          ApiErrorCode.PROGRAMME_DUPLICATE_NAME
        );
      }
      throw error;
    }
  }

  /** Saves any part, with the revision it was based on. Used by every wizard step and Settings section. */
  async updateProgramme(id: string, body: UpdateProgrammeBody) {
    try {
      const row = await apiDb.$transaction(async (tx) => {
        const current = await findProgramme(tx, id);
        const stored = readProgramme(current);
        assertCan(body.actor, "editProgramme", stored.roles);
        if (current.revision !== body.revision) throw revisionConflict(current.revision);

        const source = body.source ?? current.source;
        if (source !== current.source && current.status !== ProgrammeStatus.SETUP) {
          throw conflict(
            "The data source can only change while the programme is being set up",
            ApiErrorCode.PROGRAMME_SOURCE_LOCKED,
            { status: current.status }
          );
        }
        const next: Programme = {
          source,
          roles: body.roles ?? stored.roles,
          predictionSetup: body.predictionSetup ?? stored.predictionSetup,
          observedData: body.observedData ?? stored.observedData,
          actions: body.actions ?? stored.actions,
          templates: body.templates ?? stored.templates,
        };
        const periodType = body.periodType !== undefined ? body.periodType : current.periodType;
        const shapeProblems = findShapeProblems(next);
        if (source === "CHAP" && periodType) {
          shapeProblems.push({
            field: "periodType",
            message: "A CHAP programme uses its prediction setup's period type",
          });
        }
        if (shapeProblems.length > 0) {
          throw badRequest("Some programme settings are invalid", ApiErrorCode.VALIDATION_ERROR, {
            problems: shapeProblems,
          });
        }

        const linked = await loadLinkedTemplates(tx, next.templates);
        const linkProblems = linked.flatMap(({ link, template }) =>
          findLinkProblems(next, link, template)
        );
        if (linkProblems.length > 0) {
          throw unprocessable(
            "Some linked templates need data or settings the programme does not have",
            ApiErrorCode.TEMPLATE_INCOMPATIBLE,
            { problems: linkProblems }
          );
        }
        // An active programme stays ready to generate
        if (current.status === ProgrammeStatus.ACTIVE) {
          const missing = findActivationProblems(next, linked);
          if (missing.length > 0) {
            throw unprocessable(
              "This change would leave the active programme unable to generate bulletins",
              ApiErrorCode.PROGRAMME_NOT_READY,
              { missing }
            );
          }
        }

        await claimRevision(tx, current, body.revision);
        if (body.templates) {
          await tx.programmeTemplate.deleteMany({ where: { programmeId: id } });
          await tx.programmeTemplate.createMany({
            data: next.templates.map((link, position) => ({
              programmeId: id,
              position,
              templateId: link.templateId,
              predictionSetupId: link.predictionSetupId,
              orgUnitLevel: link.orgUnitLevel,
              defaultRecipientListId: link.defaultRecipientListId,
              defaultChannels: link.defaultChannels,
            })),
          });
        }
        return tx.programme.update({
          where: { id },
          data: {
            source,
            periodType,
            ...(body.name !== undefined && { name: body.name }),
            ...(body.icon !== undefined && { icon: body.icon }),
            ...(body.separateCertifier !== undefined && {
              separateCertifier: body.separateCertifier,
            }),
            ...(body.setupStep !== undefined &&
              current.status === ProgrammeStatus.SETUP && { setupStep: body.setupStep }),
            roles: next.roles,
            predictionSetup: next.predictionSetup,
            observedData: next.observedData,
            actions: next.actions,
            ...updatedByColumns(body.actor),
          },
          include: withLinks,
        });
      });
      return toDto(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw conflict(
          `A programme named "${body.name}" already exists`,
          ApiErrorCode.PROGRAMME_DUPLICATE_NAME
        );
      }
      throw error;
    }
  }

  /** "Finish and activate": checks everything is in place, then activates it and the DRAFT templates it links. */
  async activateProgramme(id: string, body: ProgrammeActionBody) {
    return this.makeActive(id, body, ProgrammeStatus.SETUP, "activated");
  }

  async reactivateProgramme(id: string, body: ProgrammeActionBody) {
    return this.makeActive(id, body, ProgrammeStatus.INACTIVE, "reactivated");
  }

  private async makeActive(
    id: string,
    body: ProgrammeActionBody,
    from: ProgrammeStatus,
    verb: string
  ) {
    const row = await apiDb.$transaction(async (tx) => {
      const current = await findProgramme(tx, id);
      const programme = readProgramme(current);
      assertCan(body.actor, "changeProgrammeStatus", programme.roles);
      if (current.revision !== body.revision) throw revisionConflict(current.revision);
      if (current.status !== from) throw transitionError(current.status, verb);

      const linked = await loadLinkedTemplates(tx, programme.templates);
      const missing = findActivationProblems(programme, linked);
      if (missing.length > 0) {
        throw unprocessable("The programme is not ready yet", ApiErrorCode.PROGRAMME_NOT_READY, {
          missing,
        });
      }

      await claimRevision(tx, current, body.revision);
      const drafts = linked
        .filter(({ template }) => template.status === BulletinTemplateStatus.DRAFT)
        .map(({ template }) => template.id);
      if (drafts.length > 0) {
        await tx.bulletinTemplate.updateMany({
          where: { id: { in: drafts }, status: BulletinTemplateStatus.DRAFT },
          data: {
            status: BulletinTemplateStatus.ACTIVE,
            revision: { increment: 1 },
            ...updatedByColumns(body.actor),
          },
        });
      }
      return tx.programme.update({
        where: { id },
        data: { status: ProgrammeStatus.ACTIVE, setupStep: null, ...updatedByColumns(body.actor) },
        include: withLinks,
      });
    });
    return toDto(row);
  }

  /** Stops new bulletins and hides it from programme officers. Its bulletins stay. */
  async deactivateProgramme(id: string, body: ProgrammeActionBody) {
    const row = await apiDb.$transaction(async (tx) => {
      const current = await findProgramme(tx, id);
      assertCan(body.actor, "changeProgrammeStatus", readProgramme(current).roles);
      if (current.revision !== body.revision) throw revisionConflict(current.revision);
      if (current.status !== ProgrammeStatus.ACTIVE)
        throw transitionError(current.status, "deactivated");
      await claimRevision(tx, current, body.revision);
      return tx.programme.update({
        where: { id },
        data: { status: ProgrammeStatus.INACTIVE, ...updatedByColumns(body.actor) },
        include: withLinks,
      });
    });
    return toDto(row);
  }

  /** Only a programme without bulletins; its template links go with it. */
  async deleteProgramme(id: string, body: { actor: CreateProgrammeBody["actor"] }) {
    assertAdmin(body.actor, "deleteProgramme");
    await findProgramme(apiDb, id);
    if (await apiDb.bulletin.count({ where: { programmeId: id } })) {
      throw conflict(
        "The programme has bulletins; deactivate it instead",
        ApiErrorCode.PROGRAMME_IN_USE
      );
    }
    await apiDb.programme.delete({ where: { id } });
    return { id, deleted: true };
  }
}
