import { DateTime } from "luxon";
import { type ClimatePeriodType, openEoPeriodTypeFromConfig } from "./period.ts";

/** How values combine over time: geoservice's reducers, named as in CF `cell_methods`. */
export type TimeReducer = "mean" | "sum" | "min" | "max";

/**
 * The time step between loading a dataset and aggregating it to org units, so values reach
 * DHIS2 at the step's period type. Geoservice never resamples on its own: it refuses a coarser
 * `period_type` than the data it is given.
 */
export type TemporalAggregation =
  | { kind: "none" }
  /** Geoservice's `aggregate_dekads`: day-weighted, so short third dekads are not over-counted. */
  | { kind: "dekads"; period: "month" | "week" }
  /** openEO `aggregate_temporal_period`, for regular cadences. */
  | { kind: "period"; period: "day" | "week" | "month" };

/** Step period types each regular cadence rolls up to. Weeks never roll up to months. */
const COARSER: Partial<Record<string, ClimatePeriodType[]>> = {
  hourly: ["daily", "weekly", "monthly"],
  daily: ["weekly", "monthly"],
};

/**
 * The step that turns `source` data (the dataset's period type as geoservice lists it) into
 * `target` periods. Null `source` means geoservice did not list the dataset: no step is added,
 * and geoservice reports any mismatch itself.
 */
export function temporalAggregationFor(
  source: string | null,
  target: ClimatePeriodType
): TemporalAggregation {
  if (source === null || source === target) {
    return { kind: "none" };
  }
  if (source === "dekadal" && (target === "monthly" || target === "weekly")) {
    return { kind: "dekads", period: target === "monthly" ? "month" : "week" };
  }
  if (COARSER[source]?.includes(target)) {
    return { kind: "period", period: openEoPeriodTypeFromConfig(target) };
  }
  throw new Error(`A ${source} dataset cannot be delivered as ${target} periods`);
}

const CELL_METHOD_REDUCERS: Record<string, TimeReducer> = {
  mean: "mean",
  sum: "sum",
  minimum: "min",
  min: "min",
  maximum: "max",
  max: "max",
};

/**
 * The time reducer a STAC collection's data variables declare in CF `cell_methods`
 * ("time: sum" for rainfall totals, "time: mean" for temperature). Null when they declare none
 * or disagree.
 */
export function timeReducerFromCollection(collection: unknown): TimeReducer | null {
  const variables =
    typeof collection === "object" && collection !== null
      ? (collection as { "cube:variables"?: Record<string, unknown> })["cube:variables"]
      : undefined;
  const reducers = new Set<TimeReducer>();
  for (const variable of Object.values(variables ?? {})) {
    if (typeof variable !== "object" || variable === null) {
      continue;
    }
    const { type, "cf:cell_methods": methods } = variable as {
      type?: unknown;
      "cf:cell_methods"?: unknown;
    };
    if (type !== undefined && type !== "data") {
      continue;
    }
    const entries = Array.isArray(methods) ? methods : [methods];
    for (const entry of entries) {
      const match = typeof entry === "string" ? /\btime:\s*([a-z]+)/.exec(entry) : null;
      const reducer = match ? CELL_METHOD_REDUCERS[match[1]!] : undefined;
      if (reducer) {
        reducers.add(reducer);
      }
    }
  }
  return reducers.size === 1 ? [...reducers][0]! : null;
}

/** `aggregate_dekads` reallocates means and totals only. */
export function dekadMethodFor(reducer: TimeReducer): "mean" | "sum" {
  if (reducer === "mean" || reducer === "sum") {
    return reducer;
  }
  throw new Error(
    `Dekadal ${reducer} values cannot be rolled up: geoservice aggregates dekads by mean or sum only`
  );
}

function dekadStart(date: DateTime): DateTime {
  const day = date.day >= 21 ? 21 : date.day >= 11 ? 11 : 1;
  return date.set({ day });
}

function dekadEnd(date: DateTime): DateTime {
  const start = dekadStart(date);
  return start.day === 21 ? start.endOf("month").startOf("day") : start.plus({ days: 9 });
}

/**
 * The extent to load so every dekad overlapping `extent` is read whole. A week rarely starts
 * or ends on a dekad boundary, and a dekad stamped before the week would otherwise be left out.
 */
export function dekadAlignedExtent([start, end]: [string, string]): [string, string] {
  return [
    dekadStart(DateTime.fromISO(start, { zone: "utc" })).toISODate()!,
    dekadEnd(DateTime.fromISO(end, { zone: "utc" })).toISODate()!,
  ];
}

/** openEO `filter_temporal` bounds for an inclusive day range: the end is exclusive. */
export function exclusiveEnd([start, end]: [string, string]): [string, string] {
  return [start, DateTime.fromISO(end, { zone: "utc" }).plus({ days: 1 }).toISODate()!];
}
