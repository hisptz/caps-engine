import { DateTime } from "luxon";
import {
  resolvePullPeriods,
  toPeriodId,
} from "@/services/worker/services/handlers/dhis2InstancePull/utils/periods.ts";
import { resolveRelativeYear } from "@/services/worker/utils/periods.ts";
import type { DataCheckPeriod } from "@/services/worker/services/handlers/dhis2DataCheck/schemas/config.ts";

export function resolveDataCheckPeriods(
  period: DataCheckPeriod,
  now: DateTime = DateTime.utc()
): string[] {
  if (period.mode !== "year") {
    return resolvePullPeriods(period, now);
  }
  const year = resolveRelativeYear(period.yearOffset, now.toJSDate());
  if (period.periodType === "MONTHLY") {
    return Array.from({ length: 12 }, (_, i) =>
      toPeriodId(DateTime.utc(year, i + 1, 1), "MONTHLY")
    );
  }
  const weeks = DateTime.utc(year, 6, 1).weeksInWeekYear;
  return Array.from({ length: weeks }, (_, i) =>
    toPeriodId(
      DateTime.fromObject({ weekYear: year, weekNumber: i + 1, weekday: 1 }, { zone: "utc" }),
      "WEEKLY"
    )
  );
}
