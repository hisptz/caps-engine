import { resolveRelativeYear } from "@/services/worker/utils/periods.ts";
import type { ThresholdPeriod } from "@/services/worker/services/handlers/thresholdGeneration/schemas/config.ts";

export function resolveThresholdYears(period: ThresholdPeriod, now: Date = new Date()): number[] {
  if (period.mode === "relative") {
    return [resolveRelativeYear(period.yearOffset, now)];
  }
  return [...new Set(period.years.map((year) => Number.parseInt(year, 10)))].sort((a, b) => a - b);
}
