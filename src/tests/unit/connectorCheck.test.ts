import { DateTime } from "luxon";
import { describe, expect, it, vi } from "vitest";
import {
  connectorCheckSchema,
  resolveCheckPeriods,
  runConnectorCheck,
} from "@/shared/pipeline/connectorCheck.ts";

const now = DateTime.utc(2026, 12, 14);

describe("resolveCheckPeriods", () => {
  it("uses the workflow run's fixed range when it was started for one", () => {
    expect(
      resolveCheckPeriods(
        { mode: "run", periodType: "MONTHLY" },
        { periodType: "MONTHLY", start: "202609", end: "202610" },
        now
      )
    ).toEqual(["202609", "202610"]);
  });

  it("uses the last finished period otherwise", () => {
    expect(resolveCheckPeriods({ mode: "run", periodType: "MONTHLY" }, null, now)).toEqual([
      "202611",
    ]);
  });

  it("ignores a run range of another period type", () => {
    expect(
      resolveCheckPeriods(
        { mode: "run", periodType: "MONTHLY" },
        { periodType: "WEEKLY", start: "2026W40", end: "2026W41" },
        now
      )
    ).toEqual(["202611"]);
  });
});

describe("runConnectorCheck", () => {
  const check = connectorCheckSchema.parse({
    type: "dhis2Data",
    dataElements: ["abcdefghijk", "bcdefghijkl"],
    orgUnit: { ids: ["ou1abcdefgh"] },
    period: { mode: "run", periodType: "MONTHLY" },
    minCompleteness: 80,
  });

  it("is met at or above the threshold", async () => {
    const countValues = vi.fn().mockResolvedValue({ found: 4, expected: 5, completeness: 80 });
    const result = await runConnectorCheck(
      check,
      { runPeriod: null, now },
      { resolveOrgUnits: vi.fn().mockResolvedValue(["ou1abcdefgh"]), countValues }
    );
    expect(result).toMatchObject({ met: true, completeness: 80, periods: ["202611"] });
    expect(countValues).toHaveBeenCalledWith({
      dataElements: ["abcdefghijk", "bcdefghijkl"],
      orgUnits: ["ou1abcdefgh"],
      periods: ["202611"],
      chunkOrgUnits: 50,
    });
  });

  it("is not met when nothing was expected", async () => {
    const result = await runConnectorCheck(
      { ...check, minCompleteness: 0 },
      { runPeriod: null, now },
      {
        resolveOrgUnits: vi.fn().mockResolvedValue([]),
        countValues: vi.fn().mockResolvedValue({ found: 0, expected: 0, completeness: 0 }),
      }
    );
    expect(result.met).toBe(false);
  });

  it("refuses a check without data elements", () => {
    expect(connectorCheckSchema.safeParse({ ...check, dataElements: [] }).success).toBe(false);
  });
});
