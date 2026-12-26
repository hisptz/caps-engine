import { z } from "zod";
import { isEmpty } from "lodash-es";
import { DateTime } from "luxon";
import type { StepContext } from "@/services/worker/types/service.ts";
import type { PullPeriodType } from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";
import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { capsField } from "@/shared/handlers/fields.ts";
import {
  parsePeriodId,
  periodEnd,
  toPeriodId,
} from "@/services/worker/services/handlers/dhis2InstancePull/utils/periods.ts";

// ============================================================
// Dataset columns
// A column of a CHAP dataset, and where CAPS reads its values. DHIS2 columns come from
// analytics on the CAPS instance; Open Geo Service columns come from a published table
// dataset, already aggregated to a feature collection whose feature ids are DHIS2 org unit
// UIDs, and go to CHAP without passing through DHIS2.
// ============================================================

export const dhis2ColumnSourceSchema = z.object({
  kind: z.literal("dhis2"),
  /** A data element or indicator readable through analytics */
  dataItemId: capsField(z.string().min(1), "dataElement"),
});

/** How daily values become one weekly or monthly value: rainfall adds up, temperature averages. */
export const dailyRollupSchema = z.enum(["sum", "mean"]);

export type DailyRollup = z.infer<typeof dailyRollupSchema>;

export const geoserviceColumnSourceSchema = z.object({
  kind: z.literal("geoservice"),
  /** Id of an Open Geo Service table dataset */
  tableId: z.string().min(1),
  /** Feature collection the table's values are reported on, e.g. districts */
  collection: z.string().min(1),
  /** Only rows aggregated with this reducer, e.g. mean or sum, when the table holds several */
  reducer: z.string().min(1).optional(),
  /**
   * The table holds daily values, which CAPS rolls up to the dataset's weeks or months. Open
   * Geo Service does not aggregate in time. Left out, the table already has those periods.
   */
  dailyRollup: dailyRollupSchema.optional(),
  /**
   * A DHIS2 data element that also holds this column's values. Only sent to CHAP as the
   * column's data source, so CHAP's modeling app can fetch it; CAPS keeps reading the table.
   */
  dataElementId: capsField(z.string().min(1), "dataElement").optional(),
});

export const columnSourceSchema = z.discriminatedUnion("kind", [
  dhis2ColumnSourceSchema,
  geoserviceColumnSourceSchema,
]);

export const datasetColumnSchema = z.object({
  /** The name models read, e.g. rainfall */
  name: z.string().min(1),
  source: columnSourceSchema,
});

export const datasetColumnsSchema = z
  .array(datasetColumnSchema)
  .min(1)
  .refine((columns) => new Set(columns.map(({ name }) => name)).size === columns.length, {
    message: "Each column needs its own name",
  });

export type DatasetColumn = z.infer<typeof datasetColumnSchema>;
export type ColumnSource = z.infer<typeof columnSourceSchema>;

/** One observation as CHAP takes it in `providedData`. */
export type Observation = {
  featureName: string;
  orgUnit: string;
  period: string;
  value: number;
};

/** The DHIS2 data element CHAP should record for a column, if it has one. */
export function dataSourceOf(column: DatasetColumn): string | undefined {
  return column.source.kind === "dhis2" ? column.source.dataItemId : column.source.dataElementId;
}

// ------------------------------------------------------------
// Periods: DHIS2 ids (202401, 2024W1) ↔ Open Geo Service labels (2024-01, 2024-W01)
// ------------------------------------------------------------

/** The DHIS2 period id for an Open Geo Service period label, or null for another type. */
export function geoservicePeriodToDhis2(label: string, periodType: PullPeriodType): string | null {
  if (periodType === "MONTHLY") {
    const match = /^(\d{4})-(\d{2})$/.exec(label);
    return match ? `${match[1]}${match[2]}` : null;
  }
  const match = /^(\d{4})-W(\d{2})$/.exec(label);
  return match ? `${match[1]}W${Number(match[2])}` : null;
}

/** First day of a DHIS2 monthly or ISO weekly period, as an ISO date. */
export function periodStartDate(periodId: string, periodType: PullPeriodType): string {
  if (periodType === "MONTHLY") {
    return `${periodId.slice(0, 4)}-${periodId.slice(4, 6)}-01`;
  }
  const [yearText, weekText] = periodId.split("W");
  const year = Number(yearText);
  const week = Number(weekText);
  // ISO week 1 holds 4 January; its Monday starts the week year.
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7);
  return monday.toISOString().slice(0, 10);
}

// ------------------------------------------------------------
// Readers
// ------------------------------------------------------------

type AnalyticsResponse = {
  headers: Array<{ name: string }>;
  rows: string[][];
};

/** Values of DHIS2 columns, from one analytics request. */
export async function fetchDhis2Columns({
  columns,
  periods,
  orgUnits,
}: {
  columns: Array<{ name: string; dataItemId: string }>;
  periods: string[];
  orgUnits: string[];
}): Promise<Observation[]> {
  if (columns.length === 0) return [];
  const params = new URLSearchParams();
  params.append("dimension", `pe:${periods.join(";")}`);
  params.append("dimension", `ou:${orgUnits.join(";")}`);
  params.append("dimension", `dx:${[...new Set(columns.map((c) => c.dataItemId))].join(";")}`);

  const response = await dhis2RestClient.get<AnalyticsResponse>("analytics", { params });
  const index = (name: string) => response.data.headers.findIndex((h) => h.name === name);
  const [dx, ou, pe, value] = [index("dx"), index("ou"), index("pe"), index("value")];

  const namesByItem = new Map<string, string[]>();
  for (const { name, dataItemId } of columns) {
    namesByItem.set(dataItemId, [...(namesByItem.get(dataItemId) ?? []), name]);
  }

  return (response.data.rows ?? []).flatMap((row) => {
    const parsed = parseFloat(row[value]!);
    if (!Number.isFinite(parsed)) return [];
    return (namesByItem.get(row[dx]!) ?? []).map((featureName) => ({
      featureName,
      orgUnit: row[ou]!,
      period: row[pe]!,
      value: parsed,
    }));
  });
}

type TableRow = Record<string, unknown> & {
  feature_id?: string;
  period?: string;
  value?: number | null;
};

type ReadColumnInput = {
  name: string;
  source: z.infer<typeof geoserviceColumnSourceSchema>;
  /** Consecutive periods, oldest first */
  periods: string[];
  periodType: PullPeriodType;
  /** Left out, every feature of the collection */
  orgUnits?: string[];
};

/** Rows with a value whose period starts from `start` to `end`, for the wanted org units. */
async function readTableRows(
  source: ReadColumnInput["source"],
  range: { start: string; end: string },
  orgUnits: string[] | undefined
): Promise<{ orgUnit: string; label: string; value: number }[]> {
  const response = await climateApiClient.get<{ items: TableRow[] }>(
    `tables/${encodeURIComponent(source.tableId)}/rows`,
    {
      params: {
        collection: source.collection,
        ...range,
        format: "json",
        ...(source.reducer ? { reducer: source.reducer } : {}),
      },
    }
  );
  const wanted = orgUnits ? new Set(orgUnits) : null;
  return (response.data.items ?? []).flatMap((row) => {
    if (typeof row.feature_id !== "string" || (wanted && !wanted.has(row.feature_id))) return [];
    if (typeof row.value !== "number" || !Number.isFinite(row.value)) return [];
    if (typeof row.period !== "string") return [];
    return [{ orgUnit: row.feature_id, label: row.period, value: row.value }];
  });
}

/**
 * Values of one Open Geo Service column, from GET /tables/{id}/rows. Reads tables in the
 * built-in aggregation schema (`feature_id`, `period`, `value`); a row with no value is
 * left out, as DHIS2 analytics leaves out an empty cell.
 */
export async function fetchGeoserviceColumn(input: ReadColumnInput): Promise<Observation[]> {
  const { name, source, periods, periodType, orgUnits } = input;
  if (source.dailyRollup) return rollUpDailyColumn(input, source.dailyRollup);

  const range = {
    start: periodStartDate(periods[0]!, periodType),
    end: periodStartDate(periods.at(-1)!, periodType),
  };
  const wantedPeriods = new Set(periods);
  return (await readTableRows(source, range, orgUnits)).flatMap(({ orgUnit, label, value }) => {
    const period = geoservicePeriodToDhis2(label, periodType);
    return period && wantedPeriods.has(period)
      ? [{ featureName: name, orgUnit, period, value }]
      : [];
  });
}

/** Days of daily rows read per request; a year of a few hundred org units is some MB of JSON. */
const DAILY_READ_DAYS = 366;

/**
 * Weekly or monthly values from a daily table. A period an org unit lacks a day of is left
 * out: a sum over part of a month would read as a dry month.
 */
async function rollUpDailyColumn(
  { name, source, periods, periodType, orgUnits }: ReadColumnInput,
  rollup: DailyRollup
): Promise<Observation[]> {
  const first = parsePeriodId(periods[0]!, periodType);
  const last = periodEnd(periods.at(-1)!, periodType).minus({ days: 1 });
  const wantedPeriods = new Set(periods);

  const periodOfDay = new Map<string, string>();
  const totals = new Map<string, { orgUnit: string; period: string; sum: number; days: number }>();
  for (let start = first; start <= last; start = start.plus({ days: DAILY_READ_DAYS })) {
    const end = DateTime.min(start.plus({ days: DAILY_READ_DAYS - 1 }), last);
    const rows = await readTableRows(
      source,
      { start: start.toISODate()!, end: end.toISODate()! },
      orgUnits
    );
    for (const { orgUnit, label, value } of rows) {
      let period = periodOfDay.get(label);
      if (period === undefined) {
        const day = /^\d{4}-\d{2}-\d{2}$/.test(label)
          ? DateTime.fromISO(label, { zone: "utc" })
          : null;
        if (!day?.isValid) {
          throw new Error(
            `Table "${source.tableId}" does not hold daily values (it has period "${label}")`
          );
        }
        period = toPeriodId(day, periodType);
        periodOfDay.set(label, period);
      }
      if (!wantedPeriods.has(period)) continue;
      const key = `${orgUnit}|${period}`;
      const total = totals.get(key) ?? { orgUnit, period, sum: 0, days: 0 };
      total.sum += value;
      total.days += 1;
      totals.set(key, total);
    }
  }

  const daysIn = new Map(
    periods.map((period) => [
      period,
      periodEnd(period, periodType).diff(parsePeriodId(period, periodType), "days").days,
    ])
  );
  return [...totals.values()].flatMap(({ orgUnit, period, sum, days }) =>
    days === daysIn.get(period)
      ? [{ featureName: name, orgUnit, period, value: rollup === "sum" ? sum : sum / days }]
      : []
  );
}

/** Number of values each column has. */
export function countByColumn(
  columns: DatasetColumn[],
  observations: Observation[]
): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(columns.map(({ name }) => [name, 0]));
  for (const { featureName } of observations) {
    counts[featureName] = (counts[featureName] ?? 0) + 1;
  }
  return counts;
}

/**
 * Values of every column for the periods and org units, each read from its own source. The
 * DHIS2 columns share one analytics request; each Open Geo Service column is one table read.
 */
export async function fetchColumnObservations({
  ctx,
  columns,
  periods,
  periodType,
  orgUnits,
}: {
  ctx: StepContext;
  columns: DatasetColumn[];
  periods: string[];
  periodType: PullPeriodType;
  orgUnits: string[];
}): Promise<Observation[]> {
  if (isEmpty(periods)) throw new Error("No periods to read");
  if (isEmpty(orgUnits)) throw new Error("No org units to read");

  const dhis2 = columns.flatMap((column) =>
    column.source.kind === "dhis2"
      ? [{ name: column.name, dataItemId: column.source.dataItemId }]
      : []
  );
  const observations: Observation[] = [];

  if (dhis2.length > 0) {
    await ctx.log("INFO", "Reading columns from DHIS2 analytics", {
      columns: dhis2.map(({ name }) => name),
      periods: periods.length,
      orgUnits: orgUnits.length,
    });
    observations.push(...(await fetchDhis2Columns({ columns: dhis2, periods, orgUnits })));
  }

  for (const column of columns) {
    if (column.source.kind !== "geoservice") continue;
    await ctx.log("INFO", "Reading a column from Open Geo Service", {
      column: column.name,
      tableId: column.source.tableId,
      collection: column.source.collection,
      reducer: column.source.reducer,
      dailyRollup: column.source.dailyRollup,
    });
    const values = await fetchGeoserviceColumn({
      name: column.name,
      source: column.source,
      periods,
      periodType,
      orgUnits,
    });
    const found = new Set(values.map(({ orgUnit }) => orgUnit));
    const missing = orgUnits.filter((id) => !found.has(id));
    if (missing.length > 0) {
      await ctx.log(
        "WARN",
        `"${column.name}" has no values for ${missing.length} of ${orgUnits.length} org units. ` +
          `Check that the areas "${column.source.collection}" are the dataset's org units.`,
        { column: column.name, orgUnits: missing.slice(0, 20) }
      );
    }
    observations.push(...values);
  }

  return observations;
}
