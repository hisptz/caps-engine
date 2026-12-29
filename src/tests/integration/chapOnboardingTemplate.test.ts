import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@db/client";
import { Handlers } from "@/services/worker/constants/handlers.ts";
import type { TemplatePredictionSetup } from "@/shared/templates/climatePrediction.ts";
import type { GeoservicePipelineFacts } from "@/services/api/modules/templates/service.ts";
import { clearExecutionData, createTestPrisma } from "../utils/helpers.ts";

// The services read the API's shared client; point it at the test database
const db = vi.hoisted((): { client: unknown } => ({ client: undefined }));
vi.mock("@/services/api/utils/db.ts", () => ({
  get apiDb() {
    return db.client;
  },
}));

const { TemplateService } = await import("@/services/api/modules/templates/service.ts");

// ============================================================
// Workflows from the CHAP onboarding template, against a real database: made and started
// for onboarding, then turned into routine predictions once a setup is chosen.
// ============================================================

const CASES = "CasesDataE1";

const setup: TemplatePredictionSetup = {
  id: 9,
  name: "EWARS monthly",
  backtestId: 31,
  periodType: "month",
  orgUnits: ["OrgUnitAa01"],
  covariateSources: [],
};

const tables: Record<string, GeoservicePipelineFacts> = {
  "rain-districts": { live: true, plugin: "table", tableId: "rain_districts" },
};

const lookups = {
  climateSources: vi.fn(async () => ({
    dataSources: [{ id: "era5land_precipitation_daily", periodType: "daily" }],
    collections: ["districts"],
  })),
  predictionSetup: vi.fn(async (id: number) => ({ setup: id === setup.id ? setup : null })),
  dataElementNames: vi.fn<(ids: string[]) => Promise<Record<string, string> | null>>(async () => ({
    [CASES]: "Malaria cases",
  })),
  dataElementPeriodTypes: vi.fn(async () => ({})),
  routeReachable: vi.fn(async () => true),
  pulledFromInstance: vi.fn(async () => new Set([CASES])),
  climateDatasets: vi.fn(async () => []),
  instanceName: vi.fn<(routeCode: string) => Promise<string | null>>(async () => "HMIS"),
  geoservicePipelines: vi.fn<
    (ids: string[]) => Promise<Record<string, GeoservicePipelineFacts> | null>
  >(async () => tables),
};

let prisma: PrismaClient;
let service: InstanceType<typeof TemplateService>;

beforeAll(() => {
  prisma = createTestPrisma();
  db.client = prisma;
  service = new TemplateService(lookups);
});

afterAll(async () => {
  await prisma.$disconnect();
});

afterEach(async () => {
  await clearExecutionData(prisma);
  vi.clearAllMocks();
});

function params(overrides: Record<string, unknown> = {}) {
  return {
    name: `Onboarding ${crypto.randomUUID().slice(0, 8)}`,
    periodType: "MONTHLY",
    orgUnit: { level: 3 },
    history: { start: "201801", end: "202412" },
    disease: { dataItemId: CASES, pull: { routeCode: "caps-src-hmis" } },
    climate: [
      {
        name: "rainfall",
        pipelineId: "rain-districts",
        tableId: "rain_districts",
        collection: "districts",
      },
    ],
    evaluation: { modelIds: [1, 2] },
    notify: { modellers: { users: ["UserAaaa001"], userGroups: [] } },
    ...overrides,
  };
}

const short = (name: string) => name.split(" · ")[0]!;

function pipeline<P extends { name: string }>(pipelines: P[], name: string): P {
  return pipelines.find((p) => short(p.name) === name)!;
}

const sortedNames = (pipelines: { name: string }[]) => pipelines.map((p) => short(p.name)).sort();

describe("CHAP onboarding template", () => {
  it("is listed", () => {
    expect(service.listTemplates().map((t) => t.id)).toContain("chap-onboarding");
  });

  it("refuses a climate pipeline that writes another table", async () => {
    const preview = await service.preview(
      "chap-onboarding",
      params({
        climate: [
          {
            name: "rainfall",
            pipelineId: "rain-districts",
            tableId: "other",
            collection: "districts",
          },
        ],
      })
    );

    expect(preview.errors).toEqual([
      expect.objectContaining({
        path: "climate.0.pipelineId",
        message: expect.stringContaining("writes table rain_districts, not other"),
      }),
    ]);
  });

  describe("climate from Open Geo Service datasets", () => {
    const rainfall = (dataset: Record<string, unknown> = {}) => ({
      name: "rainfall",
      dataset: {
        datasetId: "era5land_precipitation_daily",
        periodType: "daily",
        collection: "districts",
        dailyRollup: "sum",
        ...dataset,
      },
    });

    it("refuses a data source or areas Open Geo Service does not have", async () => {
      const preview = await service.preview(
        "chap-onboarding",
        params({ climate: [rainfall({ datasetId: "nope", collection: "villages" })] })
      );
      expect(preview.errors.map((e) => e.path)).toEqual([
        "climate.0.dataset.datasetId",
        "climate.0.dataset.collection",
      ]);
      expect(lookups.geoservicePipelines).not.toHaveBeenCalled();
    });

    it("creates a climate pipeline that ingests, then saves the table", async () => {
      const { workflow } = await service.create("chap-onboarding", {
        params: params({ climate: [rainfall()] }),
        start: false,
      });
      const climate = pipeline(workflow.pipelines, "Compute climate in Open Geo Service");
      const steps = await prisma.pipelineStep.findMany({
        where: { pipelineId: climate.id },
        orderBy: { stepOrder: "asc" },
      });
      expect(steps.map((s) => s.handlerKey)).toEqual([
        Handlers.GEOSERVICE_INGEST,
        Handlers.GEOSERVICE_TABLE_SAVE,
      ]);
    });
  });

  it("creates the onboarding pipelines, waits for approval before evaluating, and starts", async () => {
    const { workflow, backfillRun } = await service.create("chap-onboarding", { params: params() });

    expect(sortedNames(workflow.pipelines)).toEqual([
      "Build the CHAP dataset",
      "Compute climate in Open Geo Service",
      "Evaluate models",
      "Pull Malaria cases from HMIS",
    ]);
    expect(workflow.cronExpr).toBeNull();
    expect(workflow.merges).toHaveLength(1);
    const dataset = pipeline(workflow.pipelines, "Build the CHAP dataset");
    const evaluate = pipeline(workflow.pipelines, "Evaluate models");
    expect(workflow.merges[0]!.targetPipelineId).toBe(dataset.id);
    expect(workflow.connectors).toEqual([
      expect.objectContaining({
        sourcePipelineId: dataset.id,
        targetPipelineId: evaluate.id,
        requiresApproval: true,
      }),
    ]);
    // Onboarding runs once straight away, from the climate and disease pipelines
    expect(backfillRun?.started).toHaveLength(2);
  });

  it("creates without starting when asked", async () => {
    const { backfillRun } = await service.create("chap-onboarding", {
      params: params(),
      start: false,
    });

    expect(backfillRun).toBeNull();
    await expect(prisma.workflowRun.count()).resolves.toBe(0);
  });

  it("turns into routine predictions once a setup is chosen, keeping the data pipelines", async () => {
    const first = params();
    const { workflow } = await service.create("chap-onboarding", { params: first });
    const climate = pipeline(workflow.pipelines, "Compute climate in Open Geo Service");
    const disease = pipeline(workflow.pipelines, "Pull Malaria cases from HMIS");

    const updated = await service.updateSetup(workflow.id, {
      params: {
        ...first,
        prediction: { predictionSetupId: 9, recentPeriods: 2, cronExpr: "0 6 * * 1" },
      },
      force: false,
    });

    expect(updated.cronExpr).toBe("0 6 * * 1");
    expect(sortedNames(updated.pipelines)).toEqual([
      "Compute climate in Open Geo Service",
      "Pull Malaria cases from HMIS",
      'Run the "EWARS monthly" prediction',
    ]);
    const routineClimate = pipeline(updated.pipelines, "Compute climate in Open Geo Service");
    expect(routineClimate.id).toBe(climate.id);
    expect(pipeline(updated.pipelines, "Pull Malaria cases from HMIS").id).toBe(disease.id);
    expect(routineClimate.steps[0]!.handlerConfig).toMatchObject({
      period: { mode: "rolling", count: 2 },
    });
    const prediction = pipeline(updated.pipelines, 'Run the "EWARS monthly" prediction');
    expect(prediction.steps.map((s) => s.handlerKey)).toEqual([
      Handlers.PREDICTION_TRIGGER,
      Handlers.PREDICTION_POLL,
      Handlers.DHIS2_NOTIFY,
    ]);
    // The merge now leads to the prediction; the approval connector went with the evaluations
    expect(updated.merges).toHaveLength(1);
    expect(updated.merges[0]!.targetPipelineId).toBe(prediction.id);
    expect(updated.connectors).toHaveLength(0);
  });

  it("switches the review off on the same connector", async () => {
    const first = params();
    const { workflow } = await service.create("chap-onboarding", { params: first });
    const connectorId = workflow.connectors[0]!.id;

    const updated = await service.updateSetup(workflow.id, {
      params: { ...first, reviewData: false },
      force: false,
    });

    expect(updated.connectors).toEqual([
      expect.objectContaining({ id: connectorId, requiresApproval: false }),
    ]);
  });
});
