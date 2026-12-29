import {
  BulletinDeliveryStatus,
  BulletinPdfStatus,
  BulletinStatus,
  BulletinTemplateStatus,
  Prisma,
  ProgrammeStatus,
} from "@db/client";
import { version as capsVersion } from "../../../../../package.json";
import { apiDb } from "@/services/api/utils/db.ts";
import {
  assertCan,
  auditFields,
  createdByColumns,
  isUniqueViolation,
  revisionConflict,
  updatedByColumns,
} from "@/services/api/utils/bulletin.ts";
import { apiError, badGateway, conflict, forbidden, notFound } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import { programmeRolesSchema, type Actor, type Permission } from "@/shared/bulletin/access.ts";
import { recordEvent, type BulletinEventType } from "@/shared/bulletin/bulletins.ts";
import { sha256 } from "@/shared/bulletin/templateChecks.ts";
import { pdfRendererStatus, renderPdf } from "@/shared/clients/pdf.ts";
import { describeError } from "@/shared/utils/error.ts";
import { generateUid } from "@/shared/utils/uid.ts";
import type {
  CertifyBody,
  CorrectBody,
  DeliveriesQuery,
  DisseminateBody,
  GenerateBody,
  ListQuery,
  RenderBody,
  ReturnBody,
  SaveBody,
  SubmitBody,
  WithdrawBody,
} from "@/services/api/modules/bulletins/model.ts";

type Tx = Prisma.TransactionClient;

const MB = 1024 * 1024;
const MAX_CONTENT = 5 * MB;
const MAX_HTML = 10 * MB;

const { DRAFT, IN_REVIEW, CERTIFIED, SENDING, DISSEMINATED, SUPERSEDED } = BulletinStatus;
const OPEN = [DRAFT, IN_REVIEW, CERTIFIED, SENDING];

const include = {
  programme: { select: { id: true, name: true, roles: true, separateCertifier: true } },
  template: { select: { template: { select: { name: true, version: true } } } },
  replacedBy: { select: { id: true } },
  file: { omit: { html: true, pdf: true } },
} satisfies Prisma.BulletinInclude;
type BulletinRow = Prisma.BulletinGetPayload<{ include: typeof include }>;

const json = (value: object) => value as Prisma.InputJsonObject;

/** Between certifying and sending, while a bulletin can still be withdrawn */
const SEND_DELAY_MS = 15 * 60_000;

/** What lists return: everything but the content and the recipients */
function summary(row: Omit<BulletinRow, "content" | "recipients" | "finalRecipients">) {
  const { file } = row;
  return {
    id: row.id,
    title: row.title,
    programme: { id: row.programme.id, name: row.programme.name },
    template: {
      id: row.templateId,
      name: row.template.template.name,
      version: row.templateVersion,
    },
    orgUnit: { id: row.orgUnitId, name: row.orgUnitName, level: row.orgUnitLevel },
    period: row.period,
    status: row.status,
    sentBack: row.sentBack,
    version: row.version,
    revision: row.revision,
    replacesId: row.replacesId,
    replacedById: row.replacedBy?.id ?? null,
    correction: row.correction,
    source: row.source,
    channels: row.channels,
    files: file && {
      html: { size: file.htmlSize, sha256: file.sha256 },
      pdf: { status: file.pdfStatus, size: file.pdfSize, pages: file.pdfPages },
    },
    ...auditFields(row),
    certifiedAt: row.certifiedAt,
    certifiedBy: row.certifiedById && {
      id: row.certifiedById,
      username: row.certifiedByUsername,
    },
    sendingStartsAt: row.sendingStartsAt,
    disseminatedAt: row.disseminatedAt,
  };
}

const noDeliveries = () => ({ total: 0, delivered: 0, failed: 0, inProgress: 0, queued: 0 });
type Counts = ReturnType<typeof noDeliveries>;
const COUNTED_AS: Record<BulletinDeliveryStatus, keyof Counts> = {
  QUEUED: "queued",
  SENT: "inProgress",
  DELIVERED: "delivered",
  FAILED: "failed",
};

/** Delivery counts per bulletin; a bulletin that hasn't been sent has none. */
async function deliverySummaries(bulletinIds: string[]) {
  const groups = await apiDb.bulletinDelivery.groupBy({
    by: ["bulletinId", "channel", "status"],
    where: { bulletinId: { in: bulletinIds } },
    _count: true,
    _max: { updatedAt: true },
  });
  const summaries = new Map<
    string,
    Counts & { byChannel: Record<string, Counts>; updatedAt: Date | null }
  >();
  for (const { bulletinId, channel, status, _count, _max } of groups) {
    const total = summaries.get(bulletinId) ?? {
      ...noDeliveries(),
      byChannel: {},
      updatedAt: null,
    };
    summaries.set(bulletinId, total);
    for (const counts of [total, (total.byChannel[channel] ??= noDeliveries())]) {
      counts.total += _count;
      counts[COUNTED_AS[status]] += _count;
    }
    if (_max.updatedAt && (!total.updatedAt || _max.updatedAt > total.updatedAt)) {
      total.updatedAt = _max.updatedAt;
    }
  }
  return summaries;
}

async function full(row: BulletinRow) {
  return {
    ...summary(row),
    content: row.content,
    recipients: row.recipients,
    deliverySummary: (await deliverySummaries([row.id])).get(row.id) ?? null,
  };
}

async function findBulletin(tx: Tx, id: string): Promise<BulletinRow> {
  const row = await tx.bulletin.findUnique({ where: { id }, include });
  if (!row) throw notFound(`No bulletin ${id}`, ApiErrorCode.NOT_FOUND);
  return row;
}

const assertAllowed = (actor: Actor, permission: Permission, row: BulletinRow) =>
  assertCan(actor, permission, programmeRolesSchema.parse(row.programme.roles));

function assertSize(what: string, text: string, max: number) {
  if (Buffer.byteLength(text) > max) {
    throw apiError(413, ApiErrorCode.FILE_TOO_LARGE, `${what} is over ${max / MB} MB`);
  }
}

const invalidTransition = (status: BulletinStatus) =>
  conflict(`That can't be done while the bulletin is ${status}`, ApiErrorCode.INVALID_TRANSITION, {
    status,
  });

const locked = (status: BulletinStatus) =>
  conflict("Only a draft can be changed", ApiErrorCode.BULLETIN_LOCKED, { status });

/** Creates a bulletin unless one is already open for its programme, template, org unit and period. */
async function createDraft(
  data: Prisma.BulletinUncheckedCreateInput,
  event: { type: BulletinEventType; outcome: string; actor: Actor }
) {
  const { programmeId, templateId, orgUnitId, period } = data;
  const assertNoneOpen = async () => {
    const open = await apiDb.bulletin.findFirst({
      // A correction starts while the version it corrects may still be sending
      where: {
        programmeId,
        templateId,
        orgUnitId,
        period,
        status: { in: OPEN },
        ...(data.replacesId && { id: { not: data.replacesId } }),
      },
      select: { id: true },
    });
    if (open) {
      throw conflict(
        "A bulletin is already open for this template, organisation unit and period",
        ApiErrorCode.BULLETIN_EXISTS,
        { existingId: open.id }
      );
    }
  };
  await assertNoneOpen();
  try {
    return await apiDb.$transaction(async (tx) => {
      const row = await tx.bulletin.create({ data, include });
      await recordEvent(tx, { bulletinId: row.id, ...event });
      return row;
    });
  } catch (error) {
    // Someone else created it at the same moment
    if (isUniqueViolation(error)) await assertNoneOpen();
    throw error;
  }
}

/** One change to a bulletin: who may make it, from which states, and what it writes. */
async function change(
  id: string,
  body: { revision?: number; actor: Actor },
  rules: {
    permission: Permission;
    from: BulletinStatus[];
    refuse?: (status: BulletinStatus) => Error;
    apply: (
      tx: Tx,
      current: BulletinRow
    ) => Promise<{
      data?: Prisma.BulletinUncheckedUpdateManyInput;
      type: BulletinEventType;
      outcome: string;
    }>;
  }
) {
  const row = await apiDb.$transaction(async (tx) => {
    const current = await findBulletin(tx, id);
    assertAllowed(body.actor, rules.permission, current);
    if (!rules.from.includes(current.status)) {
      throw (rules.refuse ?? invalidTransition)(current.status);
    }
    if (body.revision !== undefined && body.revision !== current.revision) {
      throw revisionConflict(current.revision);
    }
    const { data, ...event } = await rules.apply(tx, current);
    // The status too: the worker moves a bulletin on without a new revision
    const { count } = await tx.bulletin.updateMany({
      where: { id, revision: current.revision, status: current.status },
      data: { ...data, revision: { increment: 1 }, ...updatedByColumns(body.actor) },
    });
    if (count === 0) throw revisionConflict(current.revision + 1);
    await recordEvent(tx, { bulletinId: id, actor: body.actor, ...event });
    return findBulletin(tx, id);
  });
  return full(row);
}

export class BulletinService {
  async list(query: ListQuery) {
    const where: Prisma.BulletinWhereInput = {
      programmeId: query.programme && { in: query.programme },
      templateId: query.template,
      status: query.status && { in: query.status },
      orgUnitId: query.orgUnit && { in: query.orgUnit },
      period: query.period,
      chapRunId: query.chapRunId && { in: query.chapRunId },
      updatedAt: query.changedSince && { gte: query.changedSince },
    };
    const [rows, total] = await Promise.all([
      apiDb.bulletin.findMany({
        where,
        include,
        omit: { content: true, recipients: true, finalRecipients: true },
        orderBy: { updatedAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      apiDb.bulletin.count({ where }),
    ]);
    const deliveries = await deliverySummaries(rows.map((row) => row.id));
    return {
      items: rows.map((row) => ({
        ...summary(row),
        deliverySummary: deliveries.get(row.id) ?? null,
      })),
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        pages: Math.ceil(total / query.pageSize),
      },
    };
  }

  async get(id: string) {
    return full(await findBulletin(apiDb, id));
  }

  /** Returns `created: false` with the stored bulletin when the ID is taken. */
  async generate(body: GenerateBody) {
    if (body.id) {
      const existing = await apiDb.bulletin.findUnique({ where: { id: body.id }, include });
      if (existing) return { created: false, bulletin: await full(existing) };
    }
    assertSize("The content", JSON.stringify(body.content), MAX_CONTENT);

    const { programmeId, templateId, source, orgUnit, actor } = body;
    const programme = await apiDb.programme.findUnique({
      where: { id: programmeId },
      include: { templates: { where: { templateId }, include: { template: true } } },
    });
    if (!programme) throw notFound(`No programme ${programmeId}`, ApiErrorCode.NOT_FOUND);
    assertCan(actor, "generateBulletin", programmeRolesSchema.parse(programme.roles));
    if (programme.status !== ProgrammeStatus.ACTIVE) {
      throw conflict("The programme is not active", ApiErrorCode.PROGRAMME_INACTIVE);
    }
    const link = programme.templates[0];
    const setupId = source.type === "PREDICTION" ? source.predictionSetupId : null;
    if (!link || link.predictionSetupId !== setupId) {
      throw conflict(
        setupId
          ? `The programme doesn't link this template to prediction setup ${setupId}`
          : "The programme doesn't link this template for reports without a prediction",
        ApiErrorCode.TEMPLATE_NOT_LINKED
      );
    }
    if (link.template.status !== BulletinTemplateStatus.ACTIVE) {
      throw conflict("The template is not active", ApiErrorCode.TEMPLATE_INACTIVE);
    }

    const chapRunId = source.type === "PREDICTION" ? source.chapRunId : null;
    const row = await createDraft(
      {
        id: body.id ?? generateUid(),
        title: body.title,
        programmeId,
        templateId,
        templateVersion: link.template.version,
        orgUnitId: orgUnit.id,
        orgUnitName: orgUnit.name,
        orgUnitLevel: orgUnit.level,
        period: body.period,
        source: json(source),
        chapRunId,
        content: json(body.content),
        recipients: json(body.recipients),
        channels: body.channels,
        ...createdByColumns(actor),
      },
      {
        type: "GENERATED",
        outcome: chapRunId ? `Draft from run ${chapRunId}` : "Draft without a prediction",
        actor,
      }
    );
    return { created: true, bulletin: await full(row) };
  }

  async save(id: string, body: SaveBody) {
    if (body.content) assertSize("The content", JSON.stringify(body.content), MAX_CONTENT);
    return change(id, body, {
      permission: "editDraft",
      from: [DRAFT],
      refuse: locked,
      apply: () =>
        Promise.resolve({
          data: {
            title: body.title,
            content: body.content && json(body.content),
            recipients: body.recipients && json(body.recipients),
            channels: body.channels,
          },
          type: "UPDATED",
          outcome: "Draft saved",
        }),
    });
  }

  /** Only a draft that was never certified: what has been certified stays on record. */
  async delete(id: string, body: { actor: Actor }) {
    const row = await findBulletin(apiDb, id);
    assertAllowed(body.actor, "editDraft", row);
    const { count } = await apiDb.bulletin.deleteMany({
      where: { id, status: DRAFT, events: { none: { type: "CERTIFIED" } } },
    });
    if (count === 0) {
      throw conflict(
        "Only a draft that was never certified can be deleted",
        ApiErrorCode.BULLETIN_LOCKED,
        { status: row.status }
      );
    }
    return { id, deleted: true };
  }

  async submit(id: string, body: SubmitBody) {
    return change(id, body, {
      permission: "submitBulletin",
      from: [DRAFT],
      apply: () =>
        Promise.resolve({
          data: { status: IN_REVIEW, sentBack: Prisma.DbNull },
          type: "SUBMITTED",
          outcome: "Waiting for review",
        }),
    });
  }

  async return(id: string, body: ReturnBody) {
    const { actor, note } = body;
    return change(id, body, {
      permission: "returnBulletin",
      from: [IN_REVIEW],
      apply: () =>
        Promise.resolve({
          data: {
            status: DRAFT,
            sentBack: {
              by: { id: actor.id, username: actor.username },
              at: new Date().toISOString(),
              note,
            },
          },
          type: "RETURNED",
          outcome: note,
        }),
    });
  }

  /** Locks it and stores the document; the worker makes the PDF and sends it after the delay. */
  async certify(id: string, body: CertifyBody) {
    const { html, recipients, actor } = body;
    assertSize("The HTML", html, MAX_HTML);
    const hash = await sha256(html);

    const stored = await findBulletin(apiDb, id);
    const repeated =
      stored.status === CERTIFIED &&
      stored.certifiedById === actor.id &&
      stored.file?.sha256 === hash;
    if (repeated) return full(stored);

    return change(id, body, {
      permission: "certifyBulletin",
      from: [DRAFT, IN_REVIEW],
      apply: async (tx, current) => {
        if (current.programme.separateCertifier && current.createdById === actor.id) {
          throw forbidden(
            "Someone other than the person who generated the bulletin must certify it",
            ApiErrorCode.CERTIFIER_IS_GENERATOR
          );
        }
        await tx.bulletinFile.create({
          data: { bulletinId: id, html, htmlSize: Buffer.byteLength(html), sha256: hash },
        });
        if (current.replacesId) await supersede(tx, current.replacesId, current.version, actor);
        const now = Date.now();
        return {
          data: {
            status: CERTIFIED,
            sentBack: Prisma.DbNull,
            finalRecipients: recipients as Prisma.InputJsonArray,
            certifiedAt: new Date(now),
            certifiedById: actor.id,
            certifiedByUsername: actor.username,
            sendingStartsAt: new Date(now + SEND_DELAY_MS),
          },
          type: "CERTIFIED",
          outcome: "Content locked",
        };
      },
    });
  }

  /** Back to draft, while nothing has been sent yet. */
  async withdraw(id: string, body: WithdrawBody) {
    return change(id, body, {
      permission: "withdrawBulletin",
      from: [CERTIFIED],
      refuse: (status) =>
        status === DRAFT || status === IN_REVIEW
          ? invalidTransition(status)
          : conflict(
              "Sending has started; issue a correction instead",
              ApiErrorCode.BULLETIN_SENT,
              { status }
            ),
      apply: async (tx, current) => {
        await tx.bulletinFile.delete({ where: { bulletinId: id } });
        // The version it would have replaced is the current one again
        if (current.replacesId) {
          const { disseminatedAt } = await tx.bulletin.findUniqueOrThrow({
            where: { id: current.replacesId },
          });
          await tx.bulletin.update({
            where: { id: current.replacesId },
            data: { status: DISSEMINATED, disseminatedAt: disseminatedAt ?? new Date() },
          });
        }
        return {
          data: {
            status: DRAFT,
            finalRecipients: Prisma.DbNull,
            certifiedAt: null,
            certifiedById: null,
            certifiedByUsername: null,
            sendingStartsAt: null,
          },
          type: "WITHDRAWN",
          outcome: body.reason,
        };
      },
    });
  }

  /** The next version of a sent bulletin, as a draft that goes through review again. */
  async correct(id: string, body: CorrectBody) {
    const { reason, startFrom, actor } = body;
    const sent = await findBulletin(apiDb, id);
    assertAllowed(actor, "startCorrection", sent);
    if (sent.status !== SENDING && sent.status !== DISSEMINATED) {
      throw invalidTransition(sent.status);
    }
    const fresh = startFrom === "FRESH";
    const content = fresh ? body.content! : (sent.content as object);
    assertSize("The content", JSON.stringify(content), MAX_CONTENT);
    const row = await createDraft(
      {
        id: body.id ?? generateUid(),
        title: sent.title,
        programmeId: sent.programmeId,
        templateId: sent.templateId,
        templateVersion: fresh ? sent.template.template.version : sent.templateVersion,
        orgUnitId: sent.orgUnitId,
        orgUnitName: sent.orgUnitName,
        orgUnitLevel: sent.orgUnitLevel,
        period: sent.period,
        version: sent.version + 1,
        replacesId: sent.id,
        correction: { reason, startFrom },
        source: json(sent.source as object),
        chapRunId: sent.chapRunId,
        content: json(content),
        recipients: json(sent.recipients as object),
        channels: sent.channels,
        ...createdByColumns(actor),
      },
      { type: "CORRECTION_STARTED", outcome: reason, actor }
    );
    return full(row);
  }

  async html(id: string) {
    const file = await apiDb.bulletinFile.findUnique({
      where: { bulletinId: id },
      select: { html: true },
    });
    if (!file) throw await noFile(id);
    return file.html;
  }

  async pdf(id: string) {
    const file = await apiDb.bulletinFile.findUnique({
      where: { bulletinId: id },
      select: { pdf: true, pdfStatus: true, pdfPages: true },
    });
    if (!file) throw await noFile(id);
    if (!file.pdf) throw pdfNotReady(file.pdfStatus);
    return { pdf: file.pdf, pages: file.pdfPages ?? 0 };
  }

  async deliveries(id: string, query: DeliveriesQuery) {
    await findBulletin(apiDb, id);
    const rows = await apiDb.bulletinDelivery.findMany({
      where: { bulletinId: id, status: query.status },
      orderBy: [{ recipientName: "asc" }, { channel: "asc" }],
    });
    return {
      items: rows.map((row) => ({
        recipient: { key: row.recipientKey, name: row.recipientName, type: row.recipientType },
        channel: row.channel,
        status: row.status,
        attempts: row.attempts,
        lastError: row.lastError,
        updatedAt: row.updatedAt,
      })),
    };
  }

  /** Queues the failed messages, or all of them, once more; or a PDF that could not be made. */
  async disseminate(id: string, body: DisseminateBody) {
    const retry = body.mode === "RETRY_FAILED";
    return change(id, body, {
      permission: "retryDeliveries",
      from: retry ? [CERTIFIED, SENDING, DISSEMINATED] : [DISSEMINATED],
      apply: async (tx, current) => {
        if (current.status === CERTIFIED) {
          const { count } = await tx.bulletinFile.updateMany({
            where: { bulletinId: id, pdfStatus: BulletinPdfStatus.FAILED },
            data: { pdfStatus: BulletinPdfStatus.PENDING, pdfAttempts: 0, pdfDueAt: new Date() },
          });
          if (count === 0) {
            throw current.file?.pdfStatus === BulletinPdfStatus.READY
              ? invalidTransition(current.status)
              : pdfNotReady(BulletinPdfStatus.PENDING);
          }
          return { type: "RETRY_STARTED", outcome: "Making the PDF again" };
        }
        const { count } = await tx.bulletinDelivery.updateMany({
          where: { bulletinId: id, ...(retry && { status: BulletinDeliveryStatus.FAILED }) },
          data: { status: BulletinDeliveryStatus.QUEUED, attempts: 0, dueAt: new Date() },
        });
        if (count === 0) throw invalidTransition(current.status);
        return {
          data: { status: SENDING },
          type: "RETRY_STARTED",
          outcome: `${count} messages queued again`,
        };
      },
    });
  }

  async events(id: string) {
    await findBulletin(apiDb, id);
    const rows = await apiDb.bulletinEvent.findMany({
      where: { bulletinId: id },
      orderBy: { id: "desc" },
    });
    return {
      items: rows.map((row) => ({
        at: row.at,
        caller: row.callerId ? { id: row.callerId, username: row.callerUsername } : "CAPS",
        type: row.type,
        outcome: row.outcome,
      })),
    };
  }

  /** The last result per person and channel, across bulletins: who bounced last time. */
  async lastDeliveries(keys: string[]) {
    const { DELIVERED, FAILED } = BulletinDeliveryStatus;
    const rows = await apiDb.bulletinDelivery.findMany({
      where: { recipientKey: { in: keys }, status: { in: [DELIVERED, FAILED] } },
      distinct: ["recipientKey", "channel"],
      orderBy: [{ recipientKey: "asc" }, { channel: "asc" }, { updatedAt: "desc" }],
    });
    return {
      items: rows.map((row) => ({
        key: row.recipientKey,
        channel: row.channel,
        status: row.status,
        lastError: row.lastError,
        bulletinId: row.bulletinId,
        updatedAt: row.updatedAt,
      })),
    };
  }

  /** A preview by the renderer that makes the real ones; nothing is stored. */
  async preview(body: RenderBody) {
    assertSize("The HTML", body.html, MAX_HTML);
    try {
      return await renderPdf(body.html, body.page);
    } catch (error) {
      throw badGateway(describeError(error), ApiErrorCode.PDF_RENDERER_UNAVAILABLE);
    }
  }

  async health() {
    const [storage, pdfRenderer] = await Promise.all([
      apiDb.$queryRaw`SELECT 1`.then(
        () => "OK",
        () => "UNAVAILABLE"
      ),
      pdfRendererStatus(),
    ]);
    return {
      capsVersion,
      storage,
      pdfRenderer,
      channels: {
        dhis2: "CONFIGURED",
        // The mail server is set in DHIS2; without one, the deliveries say so
        email: "CONFIGURED",
        sms: "NOT_CONFIGURED",
        whatsapp: "NOT_CONFIGURED",
      },
    };
  }
}

/** A corrected version was certified: the earlier one is history, and what it hadn't sent stays unsent. */
async function supersede(tx: Tx, id: string, newVersion: number, actor: Actor) {
  await tx.bulletin.update({ where: { id }, data: { status: SUPERSEDED } });
  await tx.bulletinDelivery.updateMany({
    where: { bulletinId: id, status: BulletinDeliveryStatus.QUEUED },
    data: {
      status: BulletinDeliveryStatus.FAILED,
      lastError: `Not sent: version ${newVersion} replaced it`,
    },
  });
  await recordEvent(tx, {
    bulletinId: id,
    type: "SUPERSEDED",
    outcome: `Replaced by version ${newVersion}`,
    actor,
  });
}

/** 404 either way: no such bulletin, or one without files yet. */
async function noFile(id: string) {
  await findBulletin(apiDb, id);
  return notFound("The bulletin is not certified", ApiErrorCode.BULLETIN_NOT_CERTIFIED);
}

const pdfNotReady = (status: BulletinPdfStatus) =>
  conflict("The PDF is not ready", ApiErrorCode.PDF_NOT_READY, { status });
