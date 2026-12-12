import { describe, it, expect } from "vitest";
import { DateTime } from "luxon";
import { resolveRelativeYear } from "@/services/worker/utils/periods.ts";
import { resolveThresholdYears } from "@/services/worker/services/handlers/thresholdGeneration/utils/years.ts";
import { thresholdGenerationConfigSchema } from "@/services/worker/services/handlers/thresholdGeneration/schemas/config.ts";
import { dhis2DataCheckConfigSchema } from "@/services/worker/services/handlers/dhis2DataCheck/schemas/config.ts";
import { resolveDataCheckPeriods } from "@/services/worker/services/handlers/dhis2DataCheck/utils/periods.ts";

const JAN_15_2027 = new Date(Date.UTC(2027, 0, 15));

function thresholdConfig(period: Record<string, unknown>) {
  return {
    orgUnit: { levels: [3] },
    period,
    dataElementIds: ["fbfJHSPpUQD"],
    outputDataElementId: "cYeuwXTCPkU",
  };
}

describe("resolveRelativeYear", () => {
  it("counts from the year the run date falls in", () => {
    expect(resolveRelativeYear(0, JAN_15_2027)).toBe(2027);
    expect(resolveRelativeYear(-1, JAN_15_2027)).toBe(2026);
    expect(resolveRelativeYear(1, JAN_15_2027)).toBe(2028);
  });
});

describe("threshold period", () => {
  it("still accepts a fixed list saved without a mode", () => {
    const parsed = thresholdGenerationConfigSchema.parse(
      thresholdConfig({ years: ["2026", "2025", "2026"], periodType: "Weekly" })
    );
    expect(resolveThresholdYears(parsed.period, JAN_15_2027)).toEqual([2025, 2026]);
  });

  it("resolves a relative year from the run date", () => {
    const parsed = thresholdGenerationConfigSchema.parse(
      thresholdConfig({ mode: "relative", yearOffset: 0, periodType: "Weekly" })
    );
    expect(resolveThresholdYears(parsed.period, JAN_15_2027)).toEqual([2027]);
    expect(parsed.period.yearsToInclude).toBe(5);
  });

  it("allows next year, for a December run", () => {
    const parsed = thresholdGenerationConfigSchema.parse(
      thresholdConfig({ mode: "relative", yearOffset: 1, periodType: "Monthly" })
    );
    expect(resolveThresholdYears(parsed.period, new Date(Date.UTC(2026, 11, 1)))).toEqual([2027]);
  });

  it("rejects a relative year more than one year ahead", () => {
    expect(() =>
      thresholdGenerationConfigSchema.parse(
        thresholdConfig({ mode: "relative", yearOffset: 2, periodType: "Monthly" })
      )
    ).toThrow();
  });

  it("rejects a relative period without a year offset", () => {
    expect(() =>
      thresholdGenerationConfigSchema.parse(
        thresholdConfig({ mode: "relative", periodType: "Monthly" })
      )
    ).toThrow();
  });
});

describe("data check whole-year period", () => {
  const now = DateTime.fromJSDate(JAN_15_2027, { zone: "utc" });

  function periods(period: Record<string, unknown>) {
    const config = dhis2DataCheckConfigSchema.parse({
      dataElements: ["fbfJHSPpUQD"],
      orgUnit: { levels: [3] },
      period,
    });
    return resolveDataCheckPeriods(config.period, now);
  }

  it("gives the 12 months of last year", () => {
    const result = periods({ mode: "year", periodType: "MONTHLY", yearOffset: -1 });
    expect(result).toHaveLength(12);
    expect(result[0]).toBe("202601");
    expect(result[11]).toBe("202612");
  });

  it("gives every ISO week of the year, unpadded", () => {
    // 2026 has 53 ISO weeks
    const result = periods({ mode: "year", periodType: "WEEKLY", yearOffset: -1 });
    expect(result).toHaveLength(53);
    expect(result[0]).toBe("2026W1");
    expect(result[52]).toBe("2026W53");

    const thisYear = periods({ mode: "year", periodType: "WEEKLY", yearOffset: 0 });
    expect(thisYear).toHaveLength(52);
    expect(thisYear[51]).toBe("2027W52");
  });

  it("keeps the rolling and fixed modes working", () => {
    expect(periods({ mode: "relative", periodType: "MONTHLY", count: 2, offset: 1 })).toEqual([
      "202611",
      "202612",
    ]);
    expect(
      periods({ mode: "fixed", periodType: "MONTHLY", start: "202601", end: "202602" })
    ).toEqual(["202601", "202602"]);
  });
});
