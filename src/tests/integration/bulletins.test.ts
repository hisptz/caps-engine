import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@db/client";
import { ApiError } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import type { FinalRecipient } from "@/shared/bulletin/bulletins.ts";
import { STARTER_HTML } from "@/shared/bulletin/starterTemplates.ts";
import { renderPdf } from "@/shared/clients/pdf.ts";
import {
  sendEmail,
  sendMessageConversation,
  uploadMessageAttachment,
} from "@/services/worker/utils/dhis2.ts";
import { createTestPrisma } from "../utils/helpers.ts";

// The API services read the shared client; point them at the test database
const db = vi.hoisted((): { client: unknown } => ({ client: undefined }));
vi.mock("@/services/api/utils/db.ts", () => ({
  get apiDb() {
    return db.client;
  },
}));
vi.mock("@/shared/clients/pdf.ts", () => ({ renderPdf: vi.fn(), pdfRendererStatus: vi.fn() }));
vi.mock("@/services/worker/utils/dhis2.ts", () => ({
  sendEmail: vi.fn(),
  sendMessageConversation: vi.fn(),
  uploadMessageAttachment: vi.fn(),
}));

const { BulletinService } = await import("@/services/api/modules/bulletins/service.ts");
const { bulletinsModule } = await import("@/services/api/modules/bulletins/index.ts");
const { ProgrammeService } = await import("@/services/api/modules/programmes/service.ts");
const { BulletinDispatcher } = await import("@/services/worker/services/bulletins/dispatcher.ts");

// ============================================================
// A bulletin from Generate to Disseminated against a real database: the states, who may move it
// on, corrections, and what the worker sends. The PDF renderer, mail and DHIS2 are stand-ins.
// ============================================================

let prisma: PrismaClient;
const bulletins = new BulletinService();
let worker: InstanceType<typeof BulletinDispatcher>;

const person = (id: string, username: string) => ({ id, username, userGroups: [], admin: false });
const admin = { ...person("AdminUser01", "admin"), admin: true };
const officer = person("Officer0001", "tbanda");
const certifier = person("Certifier01", "cphiri");
const manager = person("Manager0001", "mchirwa");
const holds = ({ id, username }: typeof officer) => ({
  userGroups: [],
  users: [{ id, username }],
});

const draft = {
  programmeId: "MalariaPrg1",
  templateId: "TplMonthly1",
  orgUnit: { id: "ImspTQPwCqd", name: "Malawi", level: 1 },
  period: "202612",
  title: "Malaria bulletin for December 2026",
  source: {
    type: "PREDICTION" as const,
    predictionSetupId: "12",
    chapRunId: "87",
    alertDecisions: [],
  },
  content: { sections: [{ id: "s1", text: "Cases will rise" }] },
  recipients: { lists: [{ id: "l1", name: "National", count: 2 }], added: [], removed: [] },
  channels: ["email" as const, "dhis2" as const],
  actor: officer,
};
const mwale = {
  key: "dhis2:xE7jOejl9FI",
  name: "Dr. E. Mwale",
  type: "DHIS2_USER" as const,
  email: "mwale@example.org",
  // The DHIS2 message comes along, for the PDF
  channels: ["email" as const],
};
const chikoti = {
  key: "ext:k-chikoti",
  name: "K. Chikoti",
  type: "EXTERNAL" as const,
  email: "chikoti@example.org",
  channels: ["email" as const],
};
const html = "<!doctype html><p>Final</p>";

async function expectApiError(promise: Promise<unknown>, code: string, status?: number) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).code).toBe(code);
  if (status) expect((error as ApiError).status).toBe(status);
  return error as ApiError;
}

const generate = async () => (await bulletins.generate(draft)).bulletin;

const certify = (
  bulletin: { id: string; revision: number },
  recipients: FinalRecipient[] = [mwale, chikoti]
) =>
  bulletins.certify(bulletin.id, {
    revision: bulletin.revision,
    html,
    recipients,
    confirmed: true,
    actor: certifier,
  });

/** Lets everything that waits (send delay, retries) be due now */
async function letTimePass() {
  const past = new Date(Date.now() - 1000);
  await prisma.bulletin.updateMany({
    where: { sendingStartsAt: { not: null } },
    data: { sendingStartsAt: past },
  });
  await prisma.bulletinFile.updateMany({ data: { pdfDueAt: past } });
  await prisma.bulletinDelivery.updateMany({ data: { dueAt: past } });
}

async function sendOut(id: string) {
  await worker.tick();
  await letTimePass();
  await worker.tick();
  return bulletins.get(id);
}

const eventTypes = async (id: string) =>
  (await bulletins.events(id)).items.map((event) => event.type).reverse();

async function clear() {
  // A correction points at the version it replaces, so the newest go first
  for (const { id } of await prisma.bulletin.findMany({ orderBy: { version: "desc" } })) {
    await prisma.bulletin.delete({ where: { id } });
  }
  await prisma.programme.deleteMany();
  await prisma.bulletinTemplate.deleteMany();
}

beforeAll(() => {
  prisma = createTestPrisma();
  db.client = prisma;
  worker = new BulletinDispatcher(prisma);
});

beforeEach(async () => {
  vi.mocked(renderPdf).mockResolvedValue({ pdf: Buffer.from("%PDF"), pages: 2 });
  vi.mocked(uploadMessageAttachment).mockResolvedValue("fTpI4GOmujz");
  vi.mocked(sendMessageConversation).mockResolvedValue();
  vi.mocked(sendEmail).mockResolvedValue();
  await clear();
  const by = {
    createdById: admin.id,
    createdByUsername: admin.username,
    updatedById: admin.id,
    updatedByUsername: admin.username,
  };
  const content = { html: STARTER_HTML.PREDICTION, sha256: "x", blocks: [], requires: {} };
  await prisma.bulletinTemplate.create({
    data: {
      id: "TplMonthly1",
      name: "Monthly malaria bulletin",
      editor: "BUILDER",
      status: "ACTIVE",
      ...content,
      ...by,
      versions: {
        create: {
          version: 1,
          pageSize: "A4",
          pageOrientation: "LANDSCAPE",
          ...content,
          warnings: [],
          savedById: admin.id,
          savedByUsername: admin.username,
        },
      },
    },
  });
  await prisma.programme.create({
    data: {
      id: "MalariaPrg1",
      name: "Malaria",
      status: "ACTIVE",
      source: "CHAP",
      roles: {
        programmeOfficer: holds(officer),
        reviewerCertifier: holds(certifier),
        programmeManager: holds(manager),
      },
      predictionSetup: [{ id: "12", name: "Malaria monthly" }],
      ...by,
      templates: {
        create: {
          templateId: "TplMonthly1",
          position: 0,
          predictionSetupId: "12",
          orgUnitLevel: { mode: "SETUP_LEVEL" },
          defaultChannels: [],
        },
      },
    },
  });
});

afterAll(async () => {
  await clear();
  await prisma.$disconnect();
});

describe("writing and reviewing", () => {
  it("goes from draft to review, back with a note, and to certified", async () => {
    const made = await generate();
    expect(made).toMatchObject({
      status: "DRAFT",
      version: 1,
      revision: 1,
      programme: { id: "MalariaPrg1", name: "Malaria" },
      template: { id: "TplMonthly1", name: "Monthly malaria bulletin", version: 1 },
      content: draft.content,
      files: null,
      deliverySummary: null,
      createdBy: { id: officer.id, username: officer.username },
    });

    const { id } = made;
    const content = { sections: [] };
    const saved = await bulletins.save(id, { revision: 1, content, actor: officer });
    expect(saved).toMatchObject({ revision: 2, content, recipients: draft.recipients });

    await bulletins.submit(id, { revision: 2, actor: officer });
    const locked = await expectApiError(
      bulletins.save(id, { revision: 3, content, actor: officer }),
      ApiErrorCode.BULLETIN_LOCKED,
      409
    );
    expect(locked.details).toEqual({ status: "IN_REVIEW" });

    const back = await bulletins.return(id, { revision: 3, note: "Fix it", actor: certifier });
    expect(back).toMatchObject({
      status: "DRAFT",
      sentBack: { by: { username: "cphiri" }, note: "Fix it" },
    });
    const again = await bulletins.submit(id, { revision: 4, actor: officer });
    expect(again.sentBack).toBeNull();

    const certified = await certify(again);
    expect(certified).toMatchObject({
      status: "CERTIFIED",
      certifiedBy: { id: certifier.id, username: certifier.username },
      files: { html: { size: html.length }, pdf: { status: "PENDING" } },
    });
    const delay = certified.sendingStartsAt!.getTime() - certified.certifiedAt!.getTime();
    expect(delay).toBe(15 * 60_000);
    // A repeated request, still with the old revision, changes nothing
    expect((await certify(again)).revision).toBe(certified.revision);

    expect(await eventTypes(id)).toEqual([
      "GENERATED",
      "UPDATED",
      "SUBMITTED",
      "RETURNED",
      "SUBMITTED",
      "CERTIFIED",
    ]);
  });

  it("keeps one open bulletin per template, unit and period, also under a race", async () => {
    const results = await Promise.allSettled([generate(), generate(), generate()]);
    const made = results.filter((r) => r.status === "fulfilled");
    expect(made).toHaveLength(1);
    const id = made[0]!.value.id;
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({
          code: ApiErrorCode.BULLETIN_EXISTS,
          details: { existingId: id },
        });
      }
    }
    // Another period is another bulletin; the same ID again is the same one
    const other = await bulletins.generate({ ...draft, period: "202701" });
    expect(other.created).toBe(true);
    const repeated = await bulletins.generate({ ...draft, id });
    expect(repeated).toMatchObject({ created: false, bulletin: { id } });
  });

  it("refuses what the roles, the programme or an older revision don't allow", async () => {
    await expectApiError(
      bulletins.generate({ ...draft, actor: certifier }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
    for (const source of [
      { ...draft.source, predictionSetupId: "99" },
      { type: "ROUTINE" as const },
    ]) {
      await expectApiError(
        bulletins.generate({ ...draft, source }),
        ApiErrorCode.TEMPLATE_NOT_LINKED,
        409
      );
    }
    const { id } = await generate();
    await bulletins.save(id, { revision: 1, title: "New title", actor: officer });
    const stale = await expectApiError(
      bulletins.save(id, { revision: 1, title: "Older", actor: officer }),
      ApiErrorCode.REVISION_CONFLICT,
      409
    );
    expect(stale.details).toEqual({ currentRevision: 2 });
    await expectApiError(
      bulletins.submit(id, { revision: 2, actor: certifier }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
    await expectApiError(
      bulletins.save(id, {
        revision: 2,
        content: { text: "é".repeat(3 * 1024 * 1024) },
        actor: officer,
      }),
      ApiErrorCode.FILE_TOO_LARGE,
      413
    );

    await prisma.programme.updateMany({ data: { status: "INACTIVE" } });
    await expectApiError(
      bulletins.generate({ ...draft, period: "202701" }),
      ApiErrorCode.PROGRAMME_INACTIVE,
      409
    );
  });

  it("wants another person to certify, unless the programme says otherwise", async () => {
    const { bulletin } = await bulletins.generate({ ...draft, actor: admin });
    const byAdmin = {
      revision: 1,
      html,
      recipients: [mwale],
      confirmed: true as const,
      actor: admin,
    };
    await expectApiError(
      bulletins.certify(bulletin.id, byAdmin),
      ApiErrorCode.CERTIFIER_IS_GENERATOR,
      403
    );
    expect((await bulletins.get(bulletin.id)).files).toBeNull();
    await prisma.programme.updateMany({ data: { separateCertifier: false } });
    expect((await bulletins.certify(bulletin.id, byAdmin)).status).toBe("CERTIFIED");
  });

  it("deletes only drafts that were never certified, and no programme with bulletins", async () => {
    const programmes = new ProgrammeService();
    const { id } = await generate();
    await expectApiError(
      programmes.deleteProgramme("MalariaPrg1", { actor: admin }),
      ApiErrorCode.PROGRAMME_IN_USE,
      409
    );
    await bulletins.delete(id, { actor: officer });
    await expectApiError(bulletins.get(id), ApiErrorCode.NOT_FOUND, 404);

    const second = await generate();
    await certify(second);
    await bulletins.withdraw(second.id, { reason: "Wrong count", actor: certifier });
    await expectApiError(
      bulletins.delete(second.id, { actor: officer }),
      ApiErrorCode.BULLETIN_LOCKED,
      409
    );
  });

  it("lists without content, by the filters the screens use", async () => {
    const { id } = await generate();
    await bulletins.generate({ ...draft, period: "202701" });
    const list = (query: object) => bulletins.list({ page: 1, pageSize: 25, ...query });
    const all = await list({});
    expect(all.pagination).toEqual({ page: 1, pageSize: 25, total: 2, pages: 1 });
    expect(all.items[0]).not.toHaveProperty("content");
    expect(all.items[0]).not.toHaveProperty("recipients");
    const found = await list({ period: "202612", chapRunId: ["87", "88"], status: ["DRAFT"] });
    expect(found.items.map((item) => item.id)).toEqual([id]);
    expect((await list({ status: ["SENDING", "DISSEMINATED"] })).items).toEqual([]);
    expect((await list({ changedSince: new Date(Date.now() + 60_000) })).items).toEqual([]);

    for (const [query, total] of [
      ["status=DRAFT", 2],
      ["status=DRAFT,IN_REVIEW&programme=MalariaPrg1", 2],
      ["status=SENDING,DISSEMINATED", 0],
    ] as const) {
      const response = await bulletinsModule.handle(
        new Request(`http://localhost/bulletins?${query}`)
      );
      expect(await response.json()).toMatchObject({ pagination: { total } });
    }
  });
});

describe("sending", () => {
  it("makes the PDF, waits for the delay, then sends once per person and channel", async () => {
    const { id } = await certify(await generate(), [mwale, chikoti, mwale]);
    await expectApiError(bulletins.pdf(id), ApiErrorCode.PDF_NOT_READY, 409);
    await worker.tick();
    expect(renderPdf).toHaveBeenCalledWith(html, { orientation: "LANDSCAPE" });
    expect((await bulletins.pdf(id)).pages).toBe(2);
    expect(await bulletins.html(id)).toBe(html);
    expect((await bulletins.get(id)).status).toBe("CERTIFIED");
    expect(sendEmail).not.toHaveBeenCalled();

    await letTimePass();
    await Promise.all([worker.tick(), new BulletinDispatcher(prisma).tick()]);
    await worker.tick();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "chikoti@example.org",
        subject: draft.title,
      })
    );
    expect(sendMessageConversation).toHaveBeenCalledWith(
      expect.objectContaining({ users: ["xE7jOejl9FI"], attachments: ["fTpI4GOmujz"] })
    );
    // And the people who made it hear how it went
    expect(sendMessageConversation).toHaveBeenLastCalledWith(
      expect.objectContaining({ users: [officer.id, certifier.id] })
    );

    const sent = await bulletins.get(id);
    expect(sent.status).toBe("DISSEMINATED");
    expect(sent.disseminatedAt).not.toBeNull();
    expect(sent.deliverySummary).toMatchObject({
      total: 3,
      delivered: 3,
      failed: 0,
      byChannel: { email: { total: 2, delivered: 2 }, dhis2: { total: 1, delivered: 1 } },
    });
    expect((await eventTypes(id)).slice(-3)).toEqual([
      "PDF_READY",
      "SENDING_STARTED",
      "DISSEMINATED",
    ]);
    await expectApiError(
      bulletins.withdraw(id, { reason: "Too late", actor: certifier }),
      ApiErrorCode.BULLETIN_SENT,
      409
    );
  });

  it("does not send a bulletin withdrawn in time", async () => {
    const { id } = await certify(await generate());
    await worker.tick();
    const back = await bulletins.withdraw(id, { reason: "Wrong count", actor: certifier });
    expect(back).toMatchObject({ status: "DRAFT", files: null, certifiedAt: null });
    await expectApiError(bulletins.html(id), ApiErrorCode.BULLETIN_NOT_CERTIFIED, 404);
    expect((await sendOut(id)).status).toBe("DRAFT");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("tries again, reports what failed, and retries only that", async () => {
    vi.mocked(sendEmail).mockImplementation(({ address }) =>
      address === mwale.email ? Promise.reject(new Error("Mailbox full")) : Promise.resolve()
    );
    const noAddress = { ...chikoti, key: "ext:nobody", name: "Nobody", email: null };
    const { id } = await certify(await generate(), [mwale, chikoti, noAddress]);
    expect((await sendOut(id)).status).toBe("SENDING");
    for (let i = 0; i < 2; i++) {
      await letTimePass();
      await worker.tick();
    }
    const done = await bulletins.get(id);
    expect(done).toMatchObject({
      status: "DISSEMINATED",
      deliverySummary: { total: 4, delivered: 2, failed: 2 },
    });
    const failed = (await bulletins.deliveries(id, { status: "FAILED" })).items;
    expect(failed.map((d) => [d.recipient.name, d.attempts, d.lastError])).toEqual([
      ["Dr. E. Mwale", 3, "Mailbox full"],
      ["Nobody", 1, "No valid email address"],
    ]);
    const last = await bulletins.lastDeliveries([mwale.key, "ext:unknown"]);
    expect(last.items.map((d) => [d.channel, d.status])).toEqual([
      ["dhis2", "DELIVERED"],
      ["email", "FAILED"],
    ]);

    vi.mocked(sendEmail).mockReset().mockResolvedValue();
    await expectApiError(
      bulletins.disseminate(id, { mode: "RETRY_FAILED", actor: officer }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
    await bulletins.disseminate(id, { mode: "RETRY_FAILED", actor: manager });
    await worker.tick();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((await bulletins.get(id)).deliverySummary).toMatchObject({ delivered: 3, failed: 1 });
  });

  it("holds the bulletin back when the PDF fails, until it is made again", async () => {
    vi.mocked(renderPdf).mockRejectedValue(new Error("Renderer is down"));
    const { id } = await certify(await generate());
    for (let i = 0; i < 3; i++) {
      await worker.tick();
      await letTimePass();
    }
    await worker.tick();
    const stuck = await bulletins.get(id);
    expect(stuck).toMatchObject({ status: "CERTIFIED", files: { pdf: { status: "FAILED" } } });
    expect(renderPdf).toHaveBeenCalledTimes(3);
    expect(sendMessageConversation).toHaveBeenCalledTimes(1);

    vi.mocked(renderPdf).mockResolvedValue({ pdf: Buffer.from("%PDF"), pages: 1 });
    await bulletins.disseminate(id, { mode: "RETRY_FAILED", actor: manager });
    expect((await sendOut(id)).status).toBe("DISSEMINATED");
  });

  it("leaves a message to a person when the worker died while sending it", async () => {
    const { id } = await certify(await generate(), [chikoti]);
    await sendOut(id);
    await prisma.$executeRaw`UPDATE "bulletin_deliveries" SET "status" = 'SENT', "updatedAt" = now() at time zone 'utc' - interval '10 minutes'`;
    await prisma.bulletin.updateMany({ data: { status: "SENDING" } });
    vi.mocked(sendEmail).mockClear();
    await worker.tick();
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await bulletins.get(id)).deliverySummary).toMatchObject({ failed: 1 });
  });
});

describe("corrections", () => {
  const correction = { reason: "Nsanje is Alert", startFrom: "CERTIFIED_COPY" as const };

  it("replaces the sent version and reaches everyone who got it", async () => {
    const { id } = await certify(await generate());
    await expectApiError(
      bulletins.correct(id, { ...correction, actor: officer }),
      ApiErrorCode.INVALID_TRANSITION,
      409
    );
    await sendOut(id);
    const next = await bulletins.correct(id, { ...correction, actor: officer });
    expect(next).toMatchObject({
      status: "DRAFT",
      version: 2,
      replacesId: id,
      correction,
      content: draft.content,
      recipients: draft.recipients,
    });
    expect((await bulletins.get(id)).replacedById).toBe(next.id);
    const twice = await expectApiError(
      bulletins.correct(id, { ...correction, actor: officer }),
      ApiErrorCode.BULLETIN_EXISTS,
      409
    );
    expect(twice.details).toEqual({ existingId: next.id });

    vi.mocked(sendEmail).mockClear();
    // Chikoti isn't on the new list but got the wrong version
    await certify(next, [mwale]);
    expect((await bulletins.get(id)).status).toBe("SUPERSEDED");
    const sent = await sendOut(next.id);
    expect(sent.deliverySummary).toMatchObject({ total: 3, delivered: 3 });
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "chikoti@example.org",
        subject: `Correction: ${draft.title}`,
        text: expect.stringContaining("Nsanje is Alert"),
      })
    );
  });

  it("can start while the wrong version is still going out, and stops the rest of it", async () => {
    vi.mocked(sendEmail).mockRejectedValue(new Error("Busy"));
    const { id } = await certify(await generate());
    expect((await sendOut(id)).status).toBe("SENDING");
    const next = await bulletins.correct(id, { ...correction, actor: officer });
    await certify(next);
    const { items } = await bulletins.deliveries(id, { status: "FAILED" });
    expect(items).toHaveLength(2);
    expect(items[0]!.lastError).toBe("Not sent: version 2 replaced it");

    // Withdrawing the correction makes the sent version the current one again
    await bulletins.withdraw(next.id, { reason: "Not yet", actor: certifier });
    const first = await bulletins.get(id);
    expect(first.status).toBe("DISSEMINATED");
    expect(first.disseminatedAt).not.toBeNull();
  });
});
