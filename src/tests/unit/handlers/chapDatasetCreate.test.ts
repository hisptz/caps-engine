import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildMockContext, buildMockTaskHandle } from "@/tests/utils/helpers.ts";

vi.mock("@/services/worker/utils/chap.ts", () => ({ makeDataset: vi.fn() }));
vi.mock("@/services/worker/utils/orgUnitSelection.ts", () => ({ resolveOrgUnitIds: vi.fn() }));
vi.mock("@/services/worker/utils/orgUnitsGeoJSON.ts", () => ({ getOrgUnitsGeoJSON: vi.fn() }));
vi.mock("@/services/worker/utils/datasetColumns.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/worker/utils/datasetColumns.ts")>()),
  fetchColumnObservations: vi.fn(),
}));

import { makeDataset } from "@/services/worker/utils/chap.ts";
import { resolveOrgUnitIds } from "@/services/worker/utils/orgUnitSelection.ts";
import { getOrgUnitsGeoJSON } from "@/services/worker/utils/orgUnitsGeoJSON.ts";
import { fetchColumnObservations } from "@/services/worker/utils/datasetColumns.ts";
import {
  assertEveryColumnHasValues,
  buildDatasetRequest,
  chapDatasetCreate,
  readRejections,
} from "@/services/worker/services/handlers/chapDatasetCreate/index.ts";
import { StepPermanentError } from "@/services/worker/types/service.ts";
import { chapDatasetCreateConfigSchema } from "@/services/worker/services/handlers/chapDatasetCreate/schemas/config.ts";

const columns = [
  { name: "disease_cases", source: { kind: "dhis2" as const, dataItemId: "fbfJHSPpUQD" } },
  {
    name: "rainfall",
    source: { kind: "geoservice" as const, tableId: "era5-precip", collection: "districts" },
  },
];

const config = {
  name: "Malaria — Southern",
  period: { mode: "fixed", periodType: "MONTHLY", start: "202401", end: "202403" },
  orgUnit: { ids: ["ouA", "ouB"] },
  columns,
};

const feature = (id: string, geometry: unknown) => ({
  id,
  type: "Feature",
  properties: { id, level: "3", parent: "p", parentGraph: "p", displayName: `Name ${id}` },
  geometry,
});

describe("chap-dataset-create helpers", () => {
  it("fails when a column has no values", () => {
    expect(() =>
      assertEveryColumnHasValues(columns, [
        { featureName: "disease_cases", orgUnit: "ouA", period: "202401", value: 1 },
      ])
    ).toThrow(/rainfall \(Open Geo Service table era5-precip, areas "districts"\)/);
  });

  it("sends data sources only for columns with a DHIS2 data element", () => {
    const request = buildDatasetRequest({ name: "n", columns, features: [], observations: [] });
    expect(request.dataSources).toEqual([
      { covariate: "disease_cases", dataElementId: "fbfJHSPpUQD" },
    ]);
    expect(request.dataToBeFetched).toEqual([]);
  });

  it("reads CHAP rejections in either case style", () => {
    expect(
      readRejections([
        { orgUnit: "a", featureName: "rainfall", reason: "missing" },
        { org_unit: "b", feature_name: "x", reason: "no polygon" },
      ])
    ).toEqual([
      { orgUnit: "a", featureName: "rainfall", reason: "missing" },
      { orgUnit: "b", featureName: "x", reason: "no polygon" },
    ]);
  });

  it("refuses a config whose org unit selection is empty", () => {
    expect(chapDatasetCreateConfigSchema.safeParse({ ...config, orgUnit: {} }).success).toBe(false);
    expect(chapDatasetCreateConfigSchema.safeParse(config).success).toBe(true);
  });
});

describe("chapDatasetCreate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveOrgUnitIds).mockResolvedValue(["ouA", "ouB"]);
  });

  function ctx() {
    return buildMockContext({
      handlerConfig: config,
      tasks: { startTask: vi.fn().mockResolvedValue(buildMockTaskHandle()) },
    });
  }

  it("leaves out org units without a boundary and starts the CHAP import", async () => {
    vi.mocked(getOrgUnitsGeoJSON).mockResolvedValue({
      type: "FeatureCollection",
      features: [feature("ouA", { type: "Point", coordinates: [0, 0] }), feature("ouB", null)],
    } as never);
    vi.mocked(fetchColumnObservations).mockResolvedValue([
      { featureName: "disease_cases", orgUnit: "ouA", period: "202401", value: 4 },
      { featureName: "rainfall", orgUnit: "ouA", period: "202401", value: 90 },
    ]);
    vi.mocked(makeDataset).mockResolvedValue({ id: "job-9", importedCount: 1, rejected: [] });

    const output = await chapDatasetCreate.execute(ctx());

    expect(vi.mocked(fetchColumnObservations).mock.calls[0]![0]).toMatchObject({
      periods: ["202401", "202402", "202403"],
      periodType: "MONTHLY",
      orgUnits: ["ouA"],
    });
    const request = vi.mocked(makeDataset).mock.calls[0]![0];
    expect(request.name).toMatch(/^Malaria — Southern · \d{4}-\d{2}-\d{2}$/);
    expect((request.geojson as unknown as { features: unknown[] }).features).toHaveLength(1);
    expect(output).toMatchObject({
      jobId: "job-9",
      orgUnitCount: 1,
      observationCount: 2,
      values: { disease_cases: 1, rainfall: 1 },
      withoutBoundary: [{ id: "ouB", name: "Name ouB" }],
      periods: { start: "202401", end: "202403", count: 3 },
    });
  });

  it("fails permanently when no org unit has a boundary", async () => {
    vi.mocked(getOrgUnitsGeoJSON).mockResolvedValue({
      type: "FeatureCollection",
      features: [feature("ouA", null)],
    } as never);
    await expect(chapDatasetCreate.execute(ctx())).rejects.toBeInstanceOf(StepPermanentError);
    expect(makeDataset).not.toHaveBeenCalled();
  });
});
