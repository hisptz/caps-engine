import { BulletinTemplateStatus, Prisma, ProgrammeStatus } from "@db/client";
import { apiDb } from "@/services/api/utils/db.ts";
import {
  assertAdmin,
  auditFields,
  createdByColumns,
  revisionConflict,
  updatedByColumns,
} from "@/services/api/utils/bulletin.ts";
import { readProgramme, withLinks } from "@/services/api/modules/programmes/service.ts";
import { conflict, notFound, unprocessable } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import { findLinkProblems } from "@/shared/bulletin/programmeChecks.ts";
import { STARTER_HTML } from "@/shared/bulletin/starterTemplates.ts";
import {
  checkTemplateHtml,
  sha256,
  type TemplateRequires,
} from "@/shared/bulletin/templateChecks.ts";
import { generateUid } from "@/shared/utils/uid.ts";
import type {
  CreateTemplateBody,
  ListTemplatesQuery,
  TemplateActionBody,
  UpdateTemplateBody,
} from "@/services/api/modules/bulletinTemplates/model.ts";

type Tx = Prisma.TransactionClient;
type TemplateRow = Prisma.BulletinTemplateGetPayload<object>;

const usedBySelect = {
  programmes: { select: { programme: { select: { id: true, name: true, status: true } } } },
} as const;

const page = (row: TemplateRow) => ({ size: row.pageSize, orientation: row.pageOrientation });

function summary(
  row: TemplateRow & Prisma.BulletinTemplateGetPayload<{ include: typeof usedBySelect }>
) {
  return {
    id: row.id,
    name: row.name,
    editor: row.editor,
    status: row.status,
    page: page(row),
    version: row.version,
    requires: row.requires,
    warnings: row.warnings,
    sha256: row.sha256,
    usedBy: row.programmes.map(({ programme }) => programme),
    revision: row.revision,
    ...auditFields(row),
  };
}

function full(
  row: TemplateRow & Prisma.BulletinTemplateGetPayload<{ include: typeof usedBySelect }>
) {
  return { ...summary(row), html: row.html, blocks: row.blocks, builder: row.builder };
}

/** Runs the template checks; errors stop the save. */
function checkOrThrow(html: string) {
  const result = checkTemplateHtml(html);
  if (result.errors.length > 0) {
    throw unprocessable("The template has errors", ApiErrorCode.BULLETIN_TEMPLATE_INVALID, {
      items: [...result.errors, ...result.warnings],
    });
  }
  return result;
}

async function findTemplate(tx: Tx, id: string) {
  const row = await tx.bulletinTemplate.findUnique({ where: { id }, include: usedBySelect });
  if (!row) throw notFound(`No template ${id}`, ApiErrorCode.NOT_FOUND);
  return row;
}

/** A new version applies to every programme that links the template, so each must still be able to use it. */
async function checkLinkingProgrammes(
  tx: Tx,
  templateId: string,
  requires: TemplateRequires,
  name: string,
  status: BulletinTemplateStatus
) {
  const programmes = await tx.programme.findMany({
    where: { templates: { some: { templateId } } },
    include: withLinks,
  });
  const problems = programmes.flatMap((row) => {
    const programme = readProgramme(row);
    const link = programme.templates.find((l) => l.templateId === templateId)!;
    return findLinkProblems(programme, link, { id: templateId, name, status, requires }).map(
      (problem) => ({
        ...problem,
        programmeId: row.id,
        programmeName: row.name,
      })
    );
  });
  if (problems.length > 0) {
    throw unprocessable(
      "Programmes that use this template could not use the new version",
      ApiErrorCode.TEMPLATE_INCOMPATIBLE,
      { problems }
    );
  }
}

async function claimRevision(tx: Tx, row: { id: string; revision: number }, revision: number) {
  if (row.revision !== revision) throw revisionConflict(row.revision);
  const { count } = await tx.bulletinTemplate.updateMany({
    where: { id: row.id, revision },
    data: { revision: { increment: 1 } },
  });
  if (count === 0) {
    const current = await tx.bulletinTemplate.findUnique({
      where: { id: row.id },
      select: { revision: true },
    });
    throw revisionConflict(current?.revision ?? revision);
  }
}

export class BulletinTemplateService {
  async listTemplates(query: ListTemplatesQuery) {
    const where: Prisma.BulletinTemplateWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.usedBy && { programmes: { some: { programmeId: query.usedBy } } }),
    };
    const [rows, total] = await Promise.all([
      apiDb.bulletinTemplate.findMany({
        where,
        include: usedBySelect,
        omit: { html: true, builder: true, blocks: true },
        orderBy: { name: "asc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      apiDb.bulletinTemplate.count({ where }),
    ]);
    return {
      items: rows.map((row) => summary(row as Parameters<typeof summary>[0])),
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        pages: Math.ceil(total / query.pageSize),
      },
    };
  }

  async getTemplate(id: string) {
    return full(await findTemplate(apiDb, id));
  }

  /** Version 1, status DRAFT. Returns `created: false` with the stored template when the ID is taken. */
  async createTemplate(body: CreateTemplateBody) {
    assertAdmin(body.actor, "editTemplates");
    if (body.id) {
      const existing = await apiDb.bulletinTemplate.findUnique({
        where: { id: body.id },
        include: usedBySelect,
      });
      if (existing) return { created: false, template: full(existing) };
    }
    const html = body.html ?? STARTER_HTML[body.starter ?? "BLANK"];
    const checked = checkOrThrow(html);
    const hash = await sha256(html);
    const id = body.id ?? generateUid();
    const pageSettings = body.page ?? { size: "A4", orientation: "PORTRAIT" };
    const content = {
      pageSize: pageSettings.size,
      pageOrientation: pageSettings.orientation,
      html,
      sha256: hash,
      blocks: checked.blocks,
      requires: checked.requires,
      warnings: checked.warnings,
    };
    const row = await apiDb.bulletinTemplate.create({
      data: {
        id,
        name: body.name,
        editor: body.editor,
        status: BulletinTemplateStatus.DRAFT,
        version: 1,
        ...content,
        builder: (body.builder as Prisma.InputJsonValue | null | undefined) ?? Prisma.DbNull,
        ...createdByColumns(body.actor),
        versions: {
          create: {
            version: 1,
            ...content,
            savedById: body.actor.id,
            savedByUsername: body.actor.username,
          },
        },
      },
      include: usedBySelect,
    });
    return { created: true, template: full(row) };
  }

  /** Saves with the revision it was based on; new html or page settings make the next version. */
  async updateTemplate(id: string, body: UpdateTemplateBody) {
    assertAdmin(body.actor, "editTemplates");
    const row = await apiDb.$transaction(async (tx) => {
      const current = await findTemplate(tx, id);
      if (current.revision !== body.revision) throw revisionConflict(current.revision);

      const html = body.html ?? current.html;
      const pageSettings = body.page ?? page(current);
      const newVersion =
        html !== current.html ||
        pageSettings.size !== current.pageSize ||
        pageSettings.orientation !== current.pageOrientation;

      let content: Prisma.BulletinTemplateUpdateInput = {};
      if (newVersion) {
        const checked = checkOrThrow(html);
        const name = body.name ?? current.name;
        await checkLinkingProgrammes(tx, id, checked.requires, name, current.status);
        const version = current.version + 1;
        const fields = {
          pageSize: pageSettings.size,
          pageOrientation: pageSettings.orientation,
          html,
          sha256: await sha256(html),
          blocks: checked.blocks,
          requires: checked.requires,
          warnings: checked.warnings,
        };
        await tx.bulletinTemplateVersion.create({
          data: {
            templateId: id,
            version,
            ...fields,
            savedById: body.actor.id,
            savedByUsername: body.actor.username,
          },
        });
        content = { version, ...fields };
      }

      await claimRevision(tx, current, body.revision);
      return tx.bulletinTemplate.update({
        where: { id },
        data: {
          ...content,
          ...(body.name !== undefined && { name: body.name }),
          ...(body.editor !== undefined && { editor: body.editor }),
          ...(body.builder !== undefined && {
            builder: (body.builder as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
          }),
          ...updatedByColumns(body.actor),
        },
        include: usedBySelect,
      });
    });
    return full(row);
  }

  /** The checks on html without saving, for the code editor and the upload panel. */
  validateTemplate(html: string) {
    const result = checkTemplateHtml(html);
    return { valid: result.errors.length === 0, ...result };
  }

  async listVersions(id: string) {
    await findTemplate(apiDb, id);
    const versions = await apiDb.bulletinTemplateVersion.findMany({
      where: { templateId: id },
      select: {
        version: true,
        sha256: true,
        savedAt: true,
        savedById: true,
        savedByUsername: true,
      },
      orderBy: { version: "desc" },
    });
    return {
      items: versions.map((v) => ({
        version: v.version,
        sha256: v.sha256,
        savedAt: v.savedAt,
        savedBy: { id: v.savedById, username: v.savedByUsername },
      })),
    };
  }

  async getVersion(id: string, version: number) {
    const row = await apiDb.bulletinTemplateVersion.findUnique({
      where: { templateId_version: { templateId: id, version } },
    });
    if (!row) throw notFound(`Template ${id} has no version ${version}`, ApiErrorCode.NOT_FOUND);
    return {
      templateId: row.templateId,
      version: row.version,
      page: { size: row.pageSize, orientation: row.pageOrientation },
      html: row.html,
      sha256: row.sha256,
      blocks: row.blocks,
      requires: row.requires,
      warnings: row.warnings,
      savedAt: row.savedAt,
      savedBy: { id: row.savedById, username: row.savedByUsername },
    };
  }

  async activateTemplate(id: string, body: TemplateActionBody) {
    assertAdmin(body.actor, "editTemplates");
    return this.setStatus(id, body, BulletinTemplateStatus.ACTIVE, (current) => {
      if (current.status === BulletinTemplateStatus.ACTIVE) {
        throw conflict("The template is already active", ApiErrorCode.INVALID_TRANSITION, {
          status: current.status,
        });
      }
    });
  }

  /** An inactive template cannot be used for new bulletins; refused while an active programme links it. */
  async deactivateTemplate(id: string, body: TemplateActionBody) {
    assertAdmin(body.actor, "editTemplates");
    return this.setStatus(id, body, BulletinTemplateStatus.INACTIVE, (current) => {
      if (current.status !== BulletinTemplateStatus.ACTIVE) {
        throw conflict(
          "Only an active template can be deactivated",
          ApiErrorCode.INVALID_TRANSITION,
          {
            status: current.status,
          }
        );
      }
      const active = current.programmes
        .map(({ programme }) => programme)
        .filter((programme) => programme.status === ProgrammeStatus.ACTIVE);
      if (active.length > 0) {
        throw conflict("Active programmes use this template", ApiErrorCode.TEMPLATE_IN_USE, {
          programmes: active.map(({ id: programmeId, name }) => ({ id: programmeId, name })),
        });
      }
    });
  }

  private async setStatus(
    id: string,
    body: TemplateActionBody,
    status: BulletinTemplateStatus,
    guard: (current: Awaited<ReturnType<typeof findTemplate>>) => void
  ) {
    const row = await apiDb.$transaction(async (tx) => {
      const current = await findTemplate(tx, id);
      if (current.revision !== body.revision) throw revisionConflict(current.revision);
      guard(current);
      await claimRevision(tx, current, body.revision);
      return tx.bulletinTemplate.update({
        where: { id },
        data: { status, ...updatedByColumns(body.actor) },
        include: usedBySelect,
      });
    });
    return full(row);
  }
}
