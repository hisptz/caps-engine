import path from "node:path";
import { DateTime } from "luxon";
import {
  StepPermanentError,
  type StepContext,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import type { DataValue } from "@/services/worker/types/data.ts";
import { hasOrgUnitSelection } from "@/services/worker/schemas/orgUnit.ts";
import { fetchGeoserviceColumn } from "@/services/worker/utils/datasetColumns.ts";
import { uniqueDataValueSetFilename } from "@/services/worker/utils/dataValueSetFile.ts";
import {
  requirePeriodType,
  runGeoserviceJobs,
  type GeoserviceJob,
} from "@/services/worker/utils/geoserviceJobs.ts";
import { resolveOrgUnitsWithTask } from "@/services/worker/utils/orgUnitSelection.ts";
import { temporalExtentFromPeriod } from "@/services/worker/utils/period.ts";
import {
  coverageOf,
  endsBefore,
  sourcePeriod,
  startTableSave,
} from "@/shared/clients/geoserviceDatasets.ts";
import { listGeoserviceDatasets } from "@/shared/clients/geoservicePipelines.ts";
import { env } from "@/shared/utils";
import { resolvePullPeriods, toPeriodId } from "../dhis2InstancePull/utils/periods.ts";
import {
  geoserviceTableSaveConfigSchema,
  type GeoserviceTableSaveConfig,
} from "./schemas/config.ts";

export type GeoserviceTableSaveOutput = {
  tables: number;
  tableIds: string[];
  /** Set when columns are kept in DHIS2: the file dhis2-data-upload stores, and its size */
  filename?: string;
  count?: number;
  /** The source may have no complete period yet; the upload then skips instead of failing */
  allowEmpty?: true;
};

type Extent = { start: string; end: string };

/**
 * Handler: geoservice-table-save
 *
 * Aggregates ingested datasets to a feature collection and keeps the values in Open Geo
 * Service tables (POST /tables), one row per area and period, where the CHAP dataset and
 * prediction steps read them. Saving a period again replaces its rows and keeps the others, so
 * a scheduled run adds recent periods to the history. Tables keep the dataset's own periods:
 * daily values are rolled up to weeks or months when they are read.
 *
 * For tables also kept in DHIS2, the values are written to a file for dhis2-data-upload.
 */
export const geoserviceTableSave: StepHandler = {
  async execute(ctx) {
    const parsed = geoserviceTableSaveConfigSchema.safeParse(ctx.handlerConfig ?? {});
    if (!parsed.success) {
      throw new StepPermanentError(`Invalid geoservice-table-save config: ${parsed.error.message}`);
    }
    const config = parsed.data;
    // From when the step started, so a rolling window stays put while the step waits
    const [start, end] = temporalExtentFromPeriod(
      config.period,
      ctx.stepExecution.startedAt ?? undefined
    );
    const extent = { start, end };

    await runGeoserviceJobs({
      ctx,
      verb: "save",
      plan: () => planSaves(config, extent),
      polling: config.polling,
    });

    const output: GeoserviceTableSaveOutput = {
      tables: config.tables.length,
      tableIds: config.tables.map(({ tableId }) => tableId),
    };
    if (!config.tables.some(({ dhis2 }) => dhis2)) return output;
    return { ...output, ...(await writeDataValues(ctx, config, extent)) };
  },
};

/** One save per table, over the part of the period its dataset has. */
async function planSaves(
  { tables }: GeoserviceTableSaveConfig,
  { start, end }: Extent
): Promise<GeoserviceJob[]> {
  const datasets = await listGeoserviceDatasets();
  return tables.map((table) => {
    const { datasetId } = table;
    const dataset = datasets.find((d) => d.dataset_id === datasetId);
    const coverage = coverageOf(datasets, datasetId);
    if (!dataset || !coverage) {
      throw new StepPermanentError(`Dataset "${datasetId}" is not ingested in Open Geo Service`);
    }
    if (endsBefore(coverage, start)) {
      throw new Error(
        `Dataset "${datasetId}" has no data for ${start} to ${end} yet; it ends at ${coverage.end}`
      );
    }
    const periodType = requirePeriodType(
      datasetId,
      typeof dataset.period_type === "string" ? dataset.period_type.toLowerCase() : null
    );
    const range = {
      start: sourcePeriod(start, periodType)!,
      end: endsBefore(coverage, end) ? coverage.end : sourcePeriod(end, periodType)!,
    };
    const { tableId, name, collection, method } = table;
    return {
      key: tableId,
      input: { tableId, datasetId, collection, method, ...range },
      start: () => startTableSave({ tableId, name, datasetId, collection, method, ...range }),
    };
  });
}

/** The values of the tables kept in DHIS2, as a DataValueSet file for dhis2-data-upload. */
async function writeDataValues(
  ctx: StepContext,
  { tables, period, orgUnit }: GeoserviceTableSaveConfig,
  { start, end }: Extent
) {
  const datasets = await listGeoserviceDatasets();
  const periodType = period.periodType === "weekly" ? "WEEKLY" : "MONTHLY";
  const periodId = (date: string) =>
    toPeriodId(DateTime.fromISO(date, { zone: "utc" }), periodType);
  const periods = resolvePullPeriods({
    mode: "fixed",
    periodType,
    start: periodId(start),
    end: periodId(end),
  });
  const orgUnits = hasOrgUnitSelection(orgUnit)
    ? await resolveOrgUnitsWithTask(ctx, orgUnit)
    : undefined;

  const dataValues: DataValue[] = [];
  for (const { tableId, datasetId, collection, dhis2 } of tables) {
    if (!dhis2) continue;
    const daily = datasets.some(
      (d) => d.dataset_id === datasetId && String(d.period_type).toLowerCase() === "daily"
    );
    const values = await fetchGeoserviceColumn({
      name: tableId,
      source: {
        kind: "geoservice",
        tableId,
        collection,
        ...(daily ? { dailyRollup: dhis2.dailyRollup } : {}),
      },
      periods,
      periodType,
      orgUnits,
    });
    await ctx.log(values.length > 0 ? "INFO" : "WARN", "Read values to keep in DHIS2", {
      tableId,
      dataElementId: dhis2.dataElementId,
      values: values.length,
    });
    dataValues.push(
      ...values.map((v) => ({
        dataElement: dhis2.dataElementId,
        period: v.period,
        orgUnit: v.orgUnit,
        value: String(v.value),
      }))
    );
  }

  const filename = uniqueDataValueSetFilename("geoservice-tables");
  await Bun.write(path.resolve(env.OUTPUTS_DIR, filename), JSON.stringify({ dataValues }));
  return { filename, count: dataValues.length, allowEmpty: true as const };
}
