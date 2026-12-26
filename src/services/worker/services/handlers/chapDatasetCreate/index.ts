import { DateTime } from "luxon";
import {
  StepPermanentError,
  type StepContext,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import type { DatasetMakeRequest } from "@/services/worker/types/chap.ts";
import { makeDataset } from "@/services/worker/utils/chap.ts";
import {
  getOrgUnitsGeoJSON,
  type OrgUnitFeature,
} from "@/services/worker/utils/orgUnitsGeoJSON.ts";
import { resolveOrgUnitIds } from "@/services/worker/utils/orgUnitSelection.ts";
import { resolvePullPeriods } from "@/services/worker/services/handlers/dhis2InstancePull/utils/periods.ts";
import {
  countByColumn,
  dataSourceOf,
  fetchColumnObservations,
  type DatasetColumn,
  type Observation,
} from "@/services/worker/utils/datasetColumns.ts";
import { chapDatasetCreateConfigSchema } from "./schemas/config.ts";

export type ChapDatasetCreateOutput = {
  /** The CHAP import job; the next step waits for it and reads the dataset id */
  jobId: string;
  name: string;
  periods: { start: string; end: string; count: number };
  orgUnitCount: number;
  observationCount: number;
  /** Values sent per column */
  values: Record<string, number>;
  /** Org units left out before sending, for want of a boundary */
  withoutBoundary: Array<{ id: string; name: string }>;
  /** Org units CHAP left out, with its reason */
  rejected: Array<{ orgUnit: string; featureName: string; reason: string }>;
};

async function runTask<T>(
  ctx: StepContext,
  name: string,
  work: () => Promise<T>,
  summary: (result: T) => unknown
): Promise<T> {
  const task = await ctx.tasks.startTask(name);
  try {
    const result = await work();
    await task.succeed(summary(result));
    return result;
  } catch (error) {
    await task.fail(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

function hasBoundary(feature: OrgUnitFeature): boolean {
  return feature.geometry !== null && feature.geometry !== undefined;
}

/** Fails when a column came back with no values at all: CHAP would reject every org unit. */
export function assertEveryColumnHasValues(
  columns: DatasetColumn[],
  observations: Observation[]
): Record<string, number> {
  const counts = countByColumn(columns, observations);
  const empty = columns.filter(({ name }) => (counts[name] ?? 0) === 0);
  if (empty.length > 0) {
    const where = empty
      .map(({ name, source }) =>
        source.kind === "dhis2"
          ? `${name} (DHIS2 ${source.dataItemId})`
          : `${name} (Open Geo Service table ${source.tableId}, areas "${source.collection}")`
      )
      .join(", ");
    throw new StepPermanentError(
      `No values for ${where} in these periods and org units. Check the data is there ` +
        `(for DHIS2, that analytics has run since it was imported; for Open Geo Service, that ` +
        `the areas are the dataset's org units, e.g. districts for district data), then run again.`
    );
  }
  return counts;
}

/**
 * CHAP's rejections, `{ orgUnit, featureName, reason }` each. The generated type names another
 * model of the same name, so the fields are read defensively.
 */
export function readRejections(
  rejected: unknown[] | undefined
): ChapDatasetCreateOutput["rejected"] {
  const text = (...values: unknown[]) =>
    values.find((value): value is string => typeof value === "string") ?? "";
  return (rejected ?? []).map((entry) => {
    const row = (entry ?? {}) as Record<string, unknown>;
    return {
      orgUnit: text(row.orgUnit, row.org_unit),
      featureName: text(row.featureName, row.feature_name),
      reason: text(row.reason),
    };
  });
}

/** The request body for make-dataset. Only columns with a DHIS2 data element get a data source. */
export function buildDatasetRequest({
  name,
  columns,
  features,
  observations,
}: {
  name: string;
  columns: DatasetColumn[];
  features: OrgUnitFeature[];
  observations: Observation[];
}): DatasetMakeRequest {
  const dataSources = columns.flatMap((column) => {
    const dataElementId = dataSourceOf(column);
    return dataElementId ? [{ covariate: column.name, dataElementId }] : [];
  });
  return {
    name,
    dataSources,
    geojson: { type: "FeatureCollection", features } as unknown as DatasetMakeRequest["geojson"],
    providedData: observations,
    dataToBeFetched: [],
  };
}

/**
 * Handler: chap-dataset-create
 *
 * Builds a CHAP dataset (POST /v1/analytics/make-dataset) from columns read where each one
 * lives: DHIS2 analytics, or an Open Geo Service table sent straight to CHAP. Org units
 * without a boundary are left out first, since CHAP needs a polygon for each. CHAP imports
 * in the background, so this step only starts the import; a following prediction-poll step
 * with `readResult` waits for it and reads the dataset id.
 *
 * Output: ChapDatasetCreateOutput
 */
export const chapDatasetCreate: StepHandler = {
  async execute(ctx) {
    const config = chapDatasetCreateConfigSchema.parse(ctx.handlerConfig);
    const periods = resolvePullPeriods(config.period);
    const { periodType } = config.period;

    const features = await runTask(
      ctx,
      "get-org-units",
      async () => {
        const ids = await resolveOrgUnitIds(config.orgUnit);
        if (ids.length === 0) {
          throw new StepPermanentError("The org unit selection matches no org units");
        }
        return (await getOrgUnitsGeoJSON({ ctx, config: { ids } })).features;
      },
      (all) => ({ orgUnits: all.length, withBoundary: all.filter(hasBoundary).length })
    );
    const withBoundary = features.filter(hasBoundary);
    const withoutBoundary = features
      .filter((feature) => !hasBoundary(feature))
      .map(({ id, properties }) => ({ id, name: properties.displayName }));
    if (withoutBoundary.length > 0) {
      await ctx.log(
        "WARN",
        `${withoutBoundary.length} org units have no boundary and are left out`,
        {
          orgUnits: withoutBoundary.slice(0, 20),
        }
      );
    }
    if (withBoundary.length === 0) {
      throw new StepPermanentError(
        "None of the selected org units has a boundary in DHIS2, so CHAP cannot use them."
      );
    }
    const orgUnits = withBoundary.map(({ id }) => id);

    const observations = await runTask(
      ctx,
      "read-columns",
      () =>
        fetchColumnObservations({ ctx, columns: config.columns, periods, periodType, orgUnits }),
      (rows) => ({ values: countByColumn(config.columns, rows) })
    );
    const values = assertEveryColumnHasValues(config.columns, observations);

    const name = `${config.name} · ${DateTime.utc().toFormat("yyyy-LL-dd")}`;
    const request = buildDatasetRequest({
      name,
      columns: config.columns,
      features: withBoundary,
      observations,
    });

    const summary = await runTask(
      ctx,
      "make-dataset",
      () => makeDataset(request),
      (response) => ({
        jobId: response.id,
        importedCount: response.importedCount,
        rejected: response.rejected.length,
      })
    );
    if (!summary.id) {
      throw new StepPermanentError("CHAP accepted the dataset but returned no import job id");
    }

    const output: ChapDatasetCreateOutput = {
      jobId: summary.id,
      name,
      periods: { start: periods[0]!, end: periods.at(-1)!, count: periods.length },
      orgUnitCount: orgUnits.length,
      observationCount: observations.length,
      values,
      withoutBoundary,
      rejected: readRejections(summary.rejected),
    };
    if (output.rejected.length > 0) {
      await ctx.log("WARN", `CHAP left out ${output.rejected.length} rows`, {
        rejected: output.rejected.slice(0, 20),
      });
    }
    await ctx.log("INFO", "CHAP is importing the dataset", {
      jobId: output.jobId,
      name,
      orgUnitCount: output.orgUnitCount,
      values,
    });
    return output;
  },
};
