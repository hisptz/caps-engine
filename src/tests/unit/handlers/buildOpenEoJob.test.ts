import { describe, it, expect } from "vitest";
import { buildOpenEoJobBody } from "@/services/worker/services/handlers/climateOpenEoCreate/utils/buildJob.ts";
import type { ClimateOpenEoConfig } from "@/services/worker/services/handlers/climateOpenEo/schemas/config.ts";

const config: ClimateOpenEoConfig = {
  datasetId: "era5land_precipitation_monthly",
  exportId: "rainfall-monthly",
  aggregation: { method: "sum" },
  period: { periodType: "monthly", id: "202601" },
  orgUnit: { ids: ["OU_ALPHA"] },
};

const geometries = {
  type: "FeatureCollection" as const,
  features: [
    {
      id: "OU_ALPHA",
      type: "Feature" as const,
      properties: {
        id: "OU_ALPHA",
        level: "3",
        parent: "P1",
        parentGraph: "P1",
        displayName: "Alpha",
      },
      geometry: { type: "Point" as const, coordinates: [10, 20] },
    },
  ],
};

describe("buildOpenEoJobBody", () => {
  it("spans start period to end period when endId is set", () => {
    const body = buildOpenEoJobBody({
      config: {
        ...config,
        period: { periodType: "monthly", id: "202405", endId: "202607" },
      },
      geometries,
    });

    const graph = body.process.process_graph.agg as {
      arguments: Record<string, unknown>;
    };
    expect(graph.arguments).toMatchObject({
      temporal_extent: ["2024-05-01", "2026-07-31"],
    });
  });

  it("builds aggregate_to_dhis2_json process graph", () => {
    const body = buildOpenEoJobBody({ config, geometries, title: "test-job" });

    expect(body.title).toBe("test-job");
    const graph = body.process.process_graph.agg as {
      process_id: string;
      arguments: Record<string, unknown>;
      result: boolean;
    };
    expect(graph.process_id).toBe("aggregate_to_dhis2_json");
    expect(graph.result).toBe(true);
    expect(graph.arguments).toMatchObject({
      dataset_id: "era5land_precipitation_monthly",
      temporal_extent: ["2026-01-01", "2026-01-31"],
      export: "rainfall-monthly",
      method: "sum",
      geometries,
    });
  });

  it("spells out the graph with ad-hoc DHIS2JSON options for a data element", () => {
    const body = buildOpenEoJobBody({
      config: { ...config, exportId: undefined, variable: { dataElement: "QRvJclmKq2g" } },
      geometries,
    });

    const graph = body.process.process_graph;
    expect(graph.agg).toBeUndefined();
    expect(graph.load).toEqual({
      process_id: "load_collection",
      arguments: {
        id: "era5land_precipitation_monthly",
        temporal_extent: ["2026-01-01", "2026-01-31"],
      },
    });
    expect(graph.zonal).toEqual({
      process_id: "aggregate_spatial_weighted",
      arguments: { data: { from_node: "load" }, geometries, reducer: "sum" },
    });
    expect(graph.save).toEqual({
      process_id: "save_result",
      arguments: {
        data: { from_node: "zonal" },
        format: "DHIS2JSON",
        options: {
          data_element_id: "QRvJclmKq2g",
          org_unit_field: "feature_id",
          period_type: "month",
        },
      },
      result: true,
    });
  });
});

describe("buildOpenEoJobBody time aggregation", () => {
  const adHoc: ClimateOpenEoConfig = {
    ...config,
    datasetId: "clms_ndvi_v3_dekadal",
    exportId: undefined,
    variable: { dataElement: "QRvJclmKq2g" },
    aggregation: { method: "mean" },
  };

  it("rolls dekads up to months between loading and the org-unit aggregation", () => {
    const body = buildOpenEoJobBody({
      config: { ...adHoc, period: { periodType: "monthly", id: "202601", endId: "202603" } },
      geometries,
      temporal: { kind: "dekads", period: "month" },
      timeReducer: "mean",
    });

    const graph = body.process.process_graph as Record<
      string,
      { arguments: Record<string, unknown> }
    >;
    expect(graph.load!.arguments.temporal_extent).toEqual(["2026-01-01", "2026-03-31"]);
    expect(graph.temporal).toEqual({
      process_id: "aggregate_dekads",
      arguments: { data: { from_node: "load" }, period: "month", method: "mean" },
    });
    expect(graph.trim).toBeUndefined();
    expect(graph.zonal!.arguments.data).toEqual({ from_node: "temporal" });
    expect((graph.save!.arguments.options as Record<string, unknown>).period_type).toBe("month");
  });

  it("loads whole dekads for weeks and trims the result back to the weeks asked for", () => {
    const body = buildOpenEoJobBody({
      config: { ...adHoc, period: { periodType: "weekly", id: "2026W2" } },
      geometries,
      temporal: { kind: "dekads", period: "week" },
      timeReducer: "sum",
    });

    const graph = body.process.process_graph as Record<
      string,
      { arguments: Record<string, unknown> }
    >;
    expect(graph.load!.arguments.temporal_extent).toEqual(["2026-01-01", "2026-01-20"]);
    expect(graph.temporal!.arguments).toMatchObject({ period: "week", method: "sum" });
    expect(graph.trim).toEqual({
      process_id: "filter_temporal",
      arguments: { data: { from_node: "temporal" }, extent: ["2026-01-05", "2026-01-12"] },
    });
    expect(graph.zonal!.arguments.data).toEqual({ from_node: "trim" });
  });

  it("rolls days up with the dataset's reducer", () => {
    const body = buildOpenEoJobBody({
      config: { ...adHoc, datasetId: "chirps3_precipitation_daily" },
      geometries,
      temporal: { kind: "period", period: "month" },
      timeReducer: "sum",
    });

    const graph = body.process.process_graph as Record<
      string,
      { arguments: Record<string, unknown> }
    >;
    expect(graph.temporal!.arguments).toEqual({
      data: { from_node: "load" },
      period: "month",
      reducer: {
        process_graph: {
          reduce: {
            process_id: "sum",
            arguments: { data: { from_parameter: "data" } },
            result: true,
          },
        },
      },
    });
    expect(graph.zonal!.arguments.data).toEqual({ from_node: "temporal" });
  });
});
