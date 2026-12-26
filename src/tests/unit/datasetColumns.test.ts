import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildMockContext } from "@/tests/utils/helpers.ts";

vi.mock("@/shared/clients/dhis.ts", () => ({ dhis2RestClient: { get: vi.fn() } }));
vi.mock("@/shared/clients/climateApi.ts", () => ({ climateApiClient: { get: vi.fn() } }));

import { dhis2RestClient } from "@/shared/clients/dhis.ts";
import { climateApiClient } from "@/shared/clients/climateApi.ts";
import {
  countByColumn,
  dataSourceOf,
  datasetColumnsSchema,
  fetchColumnObservations,
  geoservicePeriodToDhis2,
  periodStartDate,
  type DatasetColumn,
} from "@/services/worker/utils/datasetColumns.ts";

const dhisGet = vi.mocked(dhis2RestClient.get);
const tableGet = vi.mocked(climateApiClient.get);

const cases: DatasetColumn = {
  name: "disease_cases",
  source: { kind: "dhis2", dataItemId: "fbfJHSPpUQD" },
};
const rainfall: DatasetColumn = {
  name: "rainfall",
  source: { kind: "geoservice", tableId: "era5-precip", collection: "districts", reducer: "sum" },
};

describe("periods", () => {
  it("turns Open Geo Service labels into DHIS2 period ids", () => {
    expect(geoservicePeriodToDhis2("2024-01", "MONTHLY")).toBe("202401");
    expect(geoservicePeriodToDhis2("2024-W03", "WEEKLY")).toBe("2024W3");
    expect(geoservicePeriodToDhis2("2024-W03", "MONTHLY")).toBeNull();
    expect(geoservicePeriodToDhis2("2024-01-05", "MONTHLY")).toBeNull();
  });

  it("finds the first day of monthly and ISO weekly periods", () => {
    expect(periodStartDate("202402", "MONTHLY")).toBe("2024-02-01");
    expect(periodStartDate("2024W1", "WEEKLY")).toBe("2024-01-01");
    expect(periodStartDate("2021W1", "WEEKLY")).toBe("2021-01-04");
    expect(periodStartDate("2020W53", "WEEKLY")).toBe("2020-12-28");
  });
});

describe("columns", () => {
  it("refuses two columns with the same name", () => {
    expect(
      datasetColumnsSchema.safeParse([cases, { ...rainfall, name: "disease_cases" }]).success
    ).toBe(false);
    expect(datasetColumnsSchema.safeParse([cases, rainfall]).success).toBe(true);
  });

  it("gives a data source only to columns with a DHIS2 data element", () => {
    expect(dataSourceOf(cases)).toBe("fbfJHSPpUQD");
    expect(dataSourceOf(rainfall)).toBeUndefined();
    expect(
      dataSourceOf({
        ...rainfall,
        source: { ...rainfall.source, dataElementId: "rainDE00001" },
      } as DatasetColumn)
    ).toBe("rainDE00001");
  });

  it("counts values per column, including empty ones", () => {
    expect(
      countByColumn(
        [cases, rainfall],
        [{ featureName: "disease_cases", orgUnit: "a", period: "202401", value: 1 }]
      )
    ).toEqual({ disease_cases: 1, rainfall: 0 });
  });
});

describe("fetchColumnObservations", () => {
  beforeEach(() => vi.resetAllMocks());

  it("reads DHIS2 columns from analytics and climate from Open Geo Service tables", async () => {
    dhisGet.mockResolvedValueOnce({
      data: {
        headers: [{ name: "dx" }, { name: "ou" }, { name: "pe" }, { name: "value" }],
        rows: [
          ["fbfJHSPpUQD", "ouA", "202401", "12"],
          ["fbfJHSPpUQD", "ouB", "202401", "not a number"],
        ],
      },
    });
    tableGet.mockResolvedValueOnce({
      data: {
        items: [
          { feature_id: "ouA", period: "2024-01", value: 103.5 },
          { feature_id: "ouA", period: "2024-02", value: 80 }, // outside the periods
          { feature_id: "ouC", period: "2024-01", value: 9 }, // not a selected org unit
          { feature_id: "ouB", period: "2024-01", value: null }, // no value
        ],
      },
    });

    const observations = await fetchColumnObservations({
      ctx: buildMockContext(),
      columns: [cases, rainfall],
      periods: ["202401"],
      periodType: "MONTHLY",
      orgUnits: ["ouA", "ouB"],
    });

    expect(observations).toEqual([
      { featureName: "disease_cases", orgUnit: "ouA", period: "202401", value: 12 },
      { featureName: "rainfall", orgUnit: "ouA", period: "202401", value: 103.5 },
    ]);
    expect(tableGet).toHaveBeenCalledWith("tables/era5-precip/rows", {
      params: {
        collection: "districts",
        start: "2024-01-01",
        end: "2024-01-01",
        format: "json",
        reducer: "sum",
      },
    });
  });

  it("skips analytics when every column comes from Open Geo Service", async () => {
    tableGet.mockResolvedValueOnce({ data: { items: [] } });
    await fetchColumnObservations({
      ctx: buildMockContext(),
      columns: [rainfall],
      periods: ["202401"],
      periodType: "MONTHLY",
      orgUnits: ["ouA"],
    });
    expect(dhisGet).not.toHaveBeenCalled();
  });

  it("says which org units the areas do not cover", async () => {
    tableGet.mockResolvedValue({
      data: { items: [{ feature_id: "ouA", period: "2024-01", value: 1 }] },
    });
    const ctx = buildMockContext();
    const read = (orgUnits: string[]) =>
      fetchColumnObservations({
        ctx,
        columns: [rainfall],
        periods: ["202401"],
        periodType: "MONTHLY",
        orgUnits,
      });

    await read(["ouA"]);
    expect(ctx.log).not.toHaveBeenCalledWith("WARN", expect.anything(), expect.anything());

    await read(["ouA", "ouB"]);
    expect(ctx.log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining('no values for 1 of 2 org units. Check that the areas "districts"'),
      { column: "rainfall", orgUnits: ["ouB"] }
    );
  });

  it("rolls daily values up to whole weeks, leaving out one with a missing day", async () => {
    const day = (n: number) => `2024-01-${String(n).padStart(2, "0")}`;
    tableGet.mockResolvedValue({
      data: {
        items: [
          ...Array.from({ length: 7 }, (_, i) => ({
            feature_id: "ouA",
            period: day(i + 1),
            value: i + 1,
          })),
          // 2024W2 lacks its Sunday
          ...Array.from({ length: 6 }, (_, i) => ({
            feature_id: "ouA",
            period: day(i + 8),
            value: 5,
          })),
        ],
      },
    });
    const read = (dailyRollup: "sum" | "mean") =>
      fetchColumnObservations({
        ctx: buildMockContext(),
        columns: [
          {
            name: "rainfall",
            source: { kind: "geoservice", tableId: "daily", collection: "districts", dailyRollup },
          },
        ],
        periods: ["2024W1", "2024W2"],
        periodType: "WEEKLY",
        orgUnits: ["ouA"],
      });

    expect(await read("sum")).toEqual([
      { featureName: "rainfall", orgUnit: "ouA", period: "2024W1", value: 28 },
    ]);
    expect(await read("mean")).toEqual([
      { featureName: "rainfall", orgUnit: "ouA", period: "2024W1", value: 4 },
    ]);
    // to the last day of the last week, not its Monday
    expect(tableGet).toHaveBeenCalledWith("tables/daily/rows", {
      params: { collection: "districts", start: "2024-01-01", end: "2024-01-14", format: "json" },
    });
  });

  it("reads years of daily values in parts that neither overlap nor leave gaps", async () => {
    tableGet.mockResolvedValue({ data: { items: [] } });
    await fetchColumnObservations({
      ctx: buildMockContext(),
      columns: [
        {
          name: "rainfall",
          source: {
            kind: "geoservice",
            tableId: "daily",
            collection: "districts",
            dailyRollup: "sum",
          },
        },
      ],
      periods: ["202301", "202412"],
      periodType: "MONTHLY",
      orgUnits: ["ouA"],
    });
    expect(
      tableGet.mock.calls.map(([, config]) => {
        const { start, end } = (config as { params: { start: string; end: string } }).params;
        return [start, end];
      })
    ).toEqual([
      ["2023-01-01", "2024-01-01"],
      ["2024-01-02", "2024-12-31"],
    ]);
  });
});
