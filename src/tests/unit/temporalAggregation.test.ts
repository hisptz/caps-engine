import { describe, it, expect } from "vitest";
import {
  dekadAlignedExtent,
  dekadMethodFor,
  temporalAggregationFor,
  timeReducerFromCollection,
} from "@/services/worker/utils/temporalAggregation.ts";

describe("temporalAggregationFor", () => {
  it("adds nothing when the dataset already has the step's period type", () => {
    expect(temporalAggregationFor("monthly", "monthly")).toEqual({ kind: "none" });
  });

  it("adds nothing when geoservice does not list the dataset", () => {
    expect(temporalAggregationFor(null, "weekly")).toEqual({ kind: "none" });
  });

  it("rolls dekads up with aggregate_dekads", () => {
    expect(temporalAggregationFor("dekadal", "monthly")).toEqual({
      kind: "dekads",
      period: "month",
    });
    expect(temporalAggregationFor("dekadal", "weekly")).toEqual({ kind: "dekads", period: "week" });
  });

  it("rolls days up with aggregate_temporal_period", () => {
    expect(temporalAggregationFor("daily", "weekly")).toEqual({ kind: "period", period: "week" });
    expect(temporalAggregationFor("daily", "monthly")).toEqual({ kind: "period", period: "month" });
  });

  it("refuses period types the dataset cannot give", () => {
    expect(() => temporalAggregationFor("dekadal", "daily")).toThrow(
      "A dekadal dataset cannot be delivered as daily periods"
    );
    expect(() => temporalAggregationFor("weekly", "monthly")).toThrow();
    expect(() => temporalAggregationFor("monthly", "weekly")).toThrow();
    expect(() => temporalAggregationFor("climatology", "monthly")).toThrow();
  });
});

describe("timeReducerFromCollection", () => {
  const withMethods = (...methods: unknown[]) => ({
    "cube:variables": Object.fromEntries(
      methods.map((m, i) => [`v${i}`, { type: "data", "cf:cell_methods": m }])
    ),
  });

  it("reads the CF time method", () => {
    expect(timeReducerFromCollection(withMethods(["time: sum"]))).toBe("sum");
    expect(timeReducerFromCollection(withMethods(["time: mean"]))).toBe("mean");
    expect(timeReducerFromCollection(withMethods(["time: maximum"]))).toBe("max");
    expect(timeReducerFromCollection(withMethods("time: minimum"))).toBe("min");
  });

  it("is null when variables declare none or disagree", () => {
    expect(timeReducerFromCollection({ "cube:variables": { ndvi: { type: "data" } } })).toBeNull();
    expect(timeReducerFromCollection(withMethods(["time: sum"], ["time: mean"]))).toBeNull();
    expect(timeReducerFromCollection(undefined)).toBeNull();
  });

  it("ignores auxiliary variables", () => {
    expect(
      timeReducerFromCollection({
        "cube:variables": {
          spatial_ref: { type: "auxiliary", "cf:cell_methods": ["time: mean"] },
          precip: { type: "data", "cf:cell_methods": ["time: sum"] },
        },
      })
    ).toBe("sum");
  });
});

describe("dekad helpers", () => {
  it("widens an extent to whole dekads", () => {
    expect(dekadAlignedExtent(["2026-01-05", "2026-01-11"])).toEqual(["2026-01-01", "2026-01-20"]);
    expect(dekadAlignedExtent(["2026-02-23", "2026-02-24"])).toEqual(["2026-02-21", "2026-02-28"]);
    expect(dekadAlignedExtent(["2026-01-01", "2026-01-31"])).toEqual(["2026-01-01", "2026-01-31"]);
  });

  it("refuses min and max for dekads", () => {
    expect(dekadMethodFor("sum")).toBe("sum");
    expect(() => dekadMethodFor("max")).toThrow("mean or sum only");
  });
});
