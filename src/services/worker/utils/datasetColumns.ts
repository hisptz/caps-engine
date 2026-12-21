import { z } from "zod";
import { isEmpty } from "lodash-es";
import type { StepContext } from "@/services/worker/types/service.ts";
import type { PullPeriodType } from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";
import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { capsField } from "@/shared/handlers/fields.ts";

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

export const geoserviceColumnSourceSchema = z.object({
  kind: z.literal("geoservice"),
  /** Id of an Open Geo Service table dataset */
  tableId: z.string().min(1),
  /** Feature collection the table's values are reported on, e.g. districts */
  collection: z.string().min(1),
  /** Only rows aggregated with this reducer, e.g. mean or sum, when the table holds several */
  reducer: z.string().min(1).optional(),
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

/**
 * Values of one Open Geo Service column, from GET /tables/{id}/rows. Reads tables in the
 * built-in aggregation schema (`feature_id`, `period`, `value`); a row with no value is
 * left out, as DHIS2 analytics leaves out an empty cell.
 */
export async function fetchGeoserviceColumn({
  name,
  source,
  periods,
  periodType,
  orgUnits,
}: {
  name: string;
  source: z.infer<typeof geoserviceColumnSourceSchema>;
  periods: string[];
  periodType: PullPeriodType;
  orgUnits: string[];
}): Promise<Observation[]> {
  const params: Record<string, string> = {
    collection: source.collection,
    start: periodStartDate(periods[0]!, periodType),
    end: periodStartDate(periods.at(-1)!, periodType),
    format: "json",
  };
  if (source.reducer) params.reducer = source.reducer;

  const response = await climateApiClient.get<{ items: TableRow[] }>(
    `tables/${encodeURIComponent(source.tableId)}/rows`,
    { params }
  );

  const wanted = new Set(orgUnits);
  const wantedPeriods = new Set(periods);
  const observations: Observation[] = [];
  for (const row of response.data.items ?? []) {
    if (typeof row.feature_id !== "string" || !wanted.has(row.feature_id)) continue;
    if (typeof row.value !== "number" || !Number.isFinite(row.value)) continue;
    const period =
      typeof row.period === "string" ? geoservicePeriodToDhis2(row.period, periodType) : null;
    if (!period || !wantedPeriods.has(period)) continue;
    observations.push({ featureName: name, orgUnit: row.feature_id, period, value: row.value });
  }
  return observations;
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
    });
    observations.push(
      ...(await fetchGeoserviceColumn({
        name: column.name,
        source: column.source,
        periods,
        periodType,
        orgUnits,
      }))
    );
  }

  return observations;
}
