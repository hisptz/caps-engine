import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@db/client";
import { ApiError } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import { STARTER_HTML } from "@/shared/bulletin/starterTemplates.ts";
import { createTestPrisma } from "../utils/helpers.ts";

// The API services read the shared client; point them at the test database
const db = vi.hoisted((): { client: unknown } => ({ client: undefined }));
vi.mock("@/services/api/utils/db.ts", () => ({
  get apiDb() {
    return db.client;
  },
}));

const { ProgrammeService } = await import("@/services/api/modules/programmes/service.ts");
const { BulletinTemplateService } =
  await import("@/services/api/modules/bulletinTemplates/service.ts");

// ============================================================
// Programmes and bulletin templates against a real database: the Add a programme wizard from
// Basics to "Finish and activate", role checks, revisions and template versions.
// ============================================================

let prisma: PrismaClient;
let programmes: InstanceType<typeof ProgrammeService>;
let templates: InstanceType<typeof BulletinTemplateService>;

const admin = { id: "AdminUser01", username: "admin", userGroups: [], admin: true };
const manager = {
  id: "Manager0001",
  username: "mchirwa",
  userGroups: ["ManagerGrp1"],
  admin: false,
};
const officer = {
  id: "Officer0001",
  username: "tbanda",
  userGroups: ["OfficerGrp1"],
  admin: false,
};

const roles = {
  programmeOfficer: {
    userGroups: [{ id: "OfficerGrp1", name: "NMCP programme officers" }],
    users: [],
  },
  reviewerCertifier: { userGroups: [], users: [{ id: "Reviewer001", username: "cphiri" }] },
  programmeManager: {
    userGroups: [{ id: "ManagerGrp1", name: "NMCP programme manager" }],
    users: [],
  },
};

const actions = (["ALERT", "WATCH", "NORMAL"] as const).map((status) => ({
  level: "ALL",
  status,
  text: `Action for {district_name} when ${status}`,
}));

const climate = (name: string) => ({
  name,
  role: "CLIMATE" as const,
  dataItem: { id: `de-${name}`, name, type: "DATA_ELEMENT" as const },
  aggregation: "SUM" as const,
});

const climateData = [
  climate("Rainfall · forecast"),
  climate("Rainfall · outlook class"),
  climate("Temperature · forecast"),
  climate("Temperature · outlook class"),
];

/** The prediction starter with a seasonal outlook, which needs Rainfall and Temperature data */
const withOutlook = STARTER_HTML.PREDICTION.replace(
  "</article>",
  '<bulletin-block type="seasonal-outlook" climate="Rainfall,Temperature"></bulletin-block>\n</article>'
);

async function expectApiError(promise: Promise<unknown>, code: string, status?: number) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  if (status) expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

beforeAll(() => {
  prisma = createTestPrisma();
  db.client = prisma;
  programmes = new ProgrammeService();
  templates = new BulletinTemplateService();
});

beforeEach(async () => {
  await prisma.programme.deleteMany();
  await prisma.bulletinTemplate.deleteMany();
});

afterAll(async () => {
  await prisma.programme.deleteMany();
  await prisma.bulletinTemplate.deleteMany();
  await prisma.$disconnect();
});

/** Steps 1–4 of the wizard for a CHAP programme with the prediction starter linked */
async function setUpChapProgramme() {
  const { programme } = await programmes.createProgramme({
    id: "MalariaPrg1",
    name: "Malaria",
    source: "CHAP",
    roles,
    actor: admin,
  });
  const step2 = await programmes.updateProgramme(programme.id, {
    revision: programme.revision,
    actor: admin,
    setupStep: 2,
    predictionSetup: [{ id: "12", name: "Malaria monthly · national" }],
    observedData: climateData,
  });
  const step3 = await programmes.updateProgramme(programme.id, {
    revision: step2.revision,
    actor: admin,
    setupStep: 3,
    actions,
  });
  // A recipient list the bulletin app keeps in the DHIS2 data store; CAPS keeps its key
  const list = { id: "NatList0001" };
  const { template } = await templates.createTemplate({
    id: "TplMonthly1",
    name: "Monthly malaria bulletin",
    editor: "BUILDER",
    starter: "PREDICTION",
    actor: admin,
  });
  const step4 = await programmes.updateProgramme(programme.id, {
    revision: step3.revision,
    actor: admin,
    setupStep: 4,
    templates: [
      {
        templateId: template.id,
        predictionSetupId: "12",
        orgUnitLevel: { mode: "SETUP_LEVEL" },
        defaultRecipientListId: list.id,
        defaultChannels: ["email", "dhis2"],
      },
    ],
  });
  return { programme: step4, template, list };
}

describe("programmes", () => {
  it("runs the wizard from Basics to Finish and activate", async () => {
    const { programme, template } = await setUpChapProgramme();
    expect(programme.status).toBe("SETUP");
    expect(programme.setupStep).toBe(4);
    expect(programme.revision).toBe(4);
    expect(programme.templates[0]).toMatchObject({
      templateId: "TplMonthly1",
      defaultChannels: ["email", "dhis2"],
    });
    expect(programme.createdBy).toEqual({ id: admin.id, username: admin.username });
    expect(template.status).toBe("DRAFT");

    const active = await programmes.activateProgramme(programme.id, {
      revision: programme.revision,
      actor: manager,
    });
    expect(active.status).toBe("ACTIVE");
    expect(active.setupStep).toBeNull();
    expect(active.updatedBy).toEqual({ id: manager.id, username: manager.username });
    expect((await templates.getTemplate(template.id)).status).toBe("ACTIVE");
  });

  it("returns the stored programme when the same ID is created again", async () => {
    const first = await programmes.createProgramme({
      id: "EpiProgram1",
      name: "EPI",
      source: "ROUTINE",
      actor: admin,
    });
    const again = await programmes.createProgramme({
      id: "EpiProgram1",
      name: "EPI",
      source: "ROUTINE",
      actor: admin,
    });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.programme.id).toBe("EpiProgram1");
    await expectApiError(
      programmes.createProgramme({ name: "EPI", source: "ROUTINE", actor: admin }),
      ApiErrorCode.PROGRAMME_DUPLICATE_NAME,
      409
    );
  });

  it("lets only administrators create and delete, and only managers edit", async () => {
    await expectApiError(
      programmes.createProgramme({ name: "Cholera", source: "ROUTINE", actor: manager }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
    const { programme } = await programmes.createProgramme({
      name: "Cholera",
      source: "ROUTINE",
      roles,
      actor: admin,
    });

    const refused = await expectApiError(
      programmes.updateProgramme(programme.id, {
        revision: 1,
        actor: officer,
        name: "Cholera weekly",
      }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
    expect(refused.details).toEqual({ permission: "editProgramme", roles: ["programmeOfficer"] });

    const renamed = await programmes.updateProgramme(programme.id, {
      revision: 1,
      actor: manager,
      name: "Cholera weekly",
    });
    expect(renamed.name).toBe("Cholera weekly");

    await expectApiError(
      programmes.deleteProgramme(programme.id, { actor: manager }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
    await programmes.deleteProgramme(programme.id, { actor: admin });
    await expectApiError(programmes.getProgramme(programme.id), ApiErrorCode.NOT_FOUND, 404);
  });

  it("refuses a save based on an older revision", async () => {
    const { programme } = await programmes.createProgramme({
      name: "Dengue",
      source: "ROUTINE",
      actor: admin,
    });
    await programmes.updateProgramme(programme.id, {
      revision: 1,
      actor: admin,
      periodType: "WEEKLY",
    });
    const err = await expectApiError(
      programmes.updateProgramme(programme.id, { revision: 1, actor: admin, icon: "mosquito" }),
      ApiErrorCode.REVISION_CONFLICT,
      409
    );
    expect(err.details).toEqual({ currentRevision: 2 });
  });

  it("refuses a template that needs data the programme has not mapped", async () => {
    const { programme } = await programmes.createProgramme({
      name: "Malaria",
      source: "CHAP",
      actor: admin,
    });
    const { template } = await templates.createTemplate({
      name: "Monthly",
      editor: "BUILDER",
      html: withOutlook,
      actor: admin,
    });
    const err = await expectApiError(
      programmes.updateProgramme(programme.id, {
        revision: 1,
        actor: admin,
        predictionSetup: [{ id: "12", name: "Malaria monthly" }],
        templates: [
          {
            templateId: template.id,
            predictionSetupId: "12",
            orgUnitLevel: { mode: "SETUP_LEVEL" },
            defaultRecipientListId: null,
            defaultChannels: [],
          },
        ],
      }),
      ApiErrorCode.TEMPLATE_INCOMPATIBLE,
      422
    );
    expect(JSON.stringify(err.details)).toContain("Rainfall · forecast");
  });

  it("lists what is missing before activation", async () => {
    const { programme } = await programmes.createProgramme({
      name: "Nutrition",
      source: "ROUTINE",
      actor: admin,
    });
    const err = await expectApiError(
      programmes.activateProgramme(programme.id, { revision: 1, actor: admin }),
      ApiErrorCode.PROGRAMME_NOT_READY,
      422
    );
    const missing = (err.details as { missing: { field: string }[] }).missing.map((m) => m.field);
    expect(missing).toContain("roles.programmeOfficer");
    expect(missing).toContain("observedData");
    expect(missing).toContain("actions");
    expect(missing).toContain("templates");
  });

  it("keeps an active programme ready and locks its source", async () => {
    const { programme } = await setUpChapProgramme();
    const active = await programmes.activateProgramme(programme.id, {
      revision: programme.revision,
      actor: admin,
    });
    await expectApiError(
      programmes.updateProgramme(programme.id, {
        revision: active.revision,
        actor: admin,
        actions: [],
      }),
      ApiErrorCode.PROGRAMME_NOT_READY,
      422
    );
    await expectApiError(
      programmes.updateProgramme(programme.id, {
        revision: active.revision,
        actor: admin,
        source: "ROUTINE",
      }),
      ApiErrorCode.PROGRAMME_SOURCE_LOCKED,
      409
    );
    const inactive = await programmes.deactivateProgramme(programme.id, {
      revision: active.revision,
      actor: manager,
    });
    expect(inactive.status).toBe("INACTIVE");
    await expectApiError(
      programmes.deactivateProgramme(programme.id, { revision: inactive.revision, actor: manager }),
      ApiErrorCode.INVALID_TRANSITION,
      409
    );
    const again = await programmes.reactivateProgramme(programme.id, {
      revision: inactive.revision,
      actor: manager,
    });
    expect(again.status).toBe("ACTIVE");
  });

  it("lists programmes by status with pagination", async () => {
    await setUpChapProgramme();
    await programmes.createProgramme({ name: "EPI", source: "ROUTINE", actor: admin });
    const setup = await programmes.listProgrammes({ status: "SETUP", page: 1, pageSize: 1 });
    expect(setup.pagination).toEqual({ page: 1, pageSize: 1, total: 2, pages: 2 });
    expect(setup.items[0]!.name).toBe("EPI");
  });
});

describe("bulletin templates", () => {
  it("refuses invalid html with line numbers", async () => {
    const err = await expectApiError(
      templates.createTemplate({
        name: "Broken",
        editor: "CODE",
        html: "<article><script></script></article>",
        actor: admin,
      }),
      ApiErrorCode.BULLETIN_TEMPLATE_INVALID,
      422
    );
    const items = (err.details as { items: { line: number; message: string }[] }).items;
    expect(items[0]).toMatchObject({ line: 1, message: "Script elements are not allowed" });
  });

  it("makes a new version when the html changes, and keeps the old one", async () => {
    const { template } = await templates.createTemplate({
      name: "Routine",
      editor: "CODE",
      starter: "ROUTINE",
      actor: admin,
    });
    const renamed = await templates.updateTemplate(template.id, {
      revision: 1,
      actor: admin,
      name: "Routine report",
    });
    expect(renamed.version).toBe(1);

    const html = STARTER_HTML.ROUTINE.replace("<h2>Notes</h2>", "<h2>Comments</h2>");
    const saved = await templates.updateTemplate(template.id, {
      revision: renamed.revision,
      actor: admin,
      html,
    });
    expect(saved.version).toBe(2);
    expect(saved.revision).toBe(3);

    const versions = await templates.listVersions(template.id);
    expect(versions.items.map((v) => v.version)).toEqual([2, 1]);
    expect((await templates.getVersion(template.id, 1)).html).toBe(STARTER_HTML.ROUTINE);
    await expectApiError(
      templates.updateTemplate(template.id, { revision: 1, actor: admin, name: "x" }),
      ApiErrorCode.REVISION_CONFLICT,
      409
    );
    await expectApiError(
      templates.updateTemplate(template.id, { revision: 3, actor: manager, name: "x" }),
      ApiErrorCode.NOT_PERMITTED,
      403
    );
  });

  it("refuses a version that a linking programme could not use", async () => {
    const { template } = await setUpChapProgramme();
    const html = STARTER_HTML.PREDICTION.replace(
      "</article>",
      '<bulletin-block type="figure" data="Reporting rate"></bulletin-block>\n</article>'
    );
    const err = await expectApiError(
      templates.updateTemplate(template.id, { revision: template.revision, actor: admin, html }),
      ApiErrorCode.TEMPLATE_INCOMPATIBLE,
      422
    );
    expect(JSON.stringify(err.details)).toContain("Reporting rate");
  });

  it("lets a programme use a trend chart only of data it has mapped", async () => {
    const { template } = await setUpChapProgramme();
    const withTrend = (data: string) =>
      templates.updateTemplate(template.id, {
        revision: template.revision,
        actor: admin,
        html: STARTER_HTML.PREDICTION.replace(
          "</article>",
          `<bulletin-block type="trend-chart" data="${data}"></bulletin-block>\n</article>`
        ),
      });
    const err = await expectApiError(
      withTrend("Cases, Reporting rate"),
      ApiErrorCode.TEMPLATE_INCOMPATIBLE,
      422
    );
    expect(JSON.stringify(err.details)).toContain("not mapped: Reporting rate");
    const saved = await withTrend("Cases, Alert threshold");
    expect(saved.requires).toMatchObject({ data: ["Cases", "Alert threshold"] });
  });

  it("will not deactivate a template an active programme links", async () => {
    const { programme } = await setUpChapProgramme();
    await programmes.activateProgramme(programme.id, {
      revision: programme.revision,
      actor: admin,
    });
    const current = await templates.getTemplate("TplMonthly1");
    await expectApiError(
      templates.deactivateTemplate(current.id, { revision: current.revision, actor: admin }),
      ApiErrorCode.TEMPLATE_IN_USE,
      409
    );
    const used = await templates.listTemplates({ usedBy: programme.id, page: 1, pageSize: 25 });
    expect(used.items.map((t) => t.id)).toEqual(["TplMonthly1"]);
    expect(used.items[0]!.usedBy).toEqual([
      { id: programme.id, name: "Malaria", status: "ACTIVE" },
    ]);
  });

  it("validates without saving", () => {
    const result = templates.validateTemplate(STARTER_HTML.BLANK);
    expect(result.valid).toBe(true);
    expect(result.blocks.map((b) => b.type)).toEqual([
      "header",
      "executive-summary",
      "actions",
      "footer",
    ]);
  });
});

describe("recipients", () => {
  it("needs a recipient list before activation", async () => {
    const { programme, template } = await setUpChapProgramme();
    const unlinked = await programmes.updateProgramme(programme.id, {
      revision: programme.revision,
      actor: admin,
      templates: [
        {
          templateId: template.id,
          predictionSetupId: "12",
          orgUnitLevel: { mode: "SETUP_LEVEL" },
          defaultRecipientListId: null,
          defaultChannels: ["email"],
        },
      ],
    });
    const err = await expectApiError(
      programmes.activateProgramme(programme.id, { revision: unlinked.revision, actor: admin }),
      ApiErrorCode.PROGRAMME_NOT_READY,
      422
    );
    expect(JSON.stringify(err.details)).toContain("Choose who receives");
  });
});
