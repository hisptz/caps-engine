import type { StepHandler } from "@/services/worker/types/service.ts";
import { climateOpenEoConfigSchema } from "../climateOpenEo/schemas/config.ts";
import { getOrgUnitsGeoJSON } from "@/services/worker/utils/orgUnitsGeoJSON.ts";
import { createOpenEoJob, startOpenEoJob } from "@/shared/clients/openeo.ts";
import { getGeoserviceDatasetPeriodType } from "@/shared/clients/geoservicePipelines.ts";
import { getStacCollection } from "@/shared/clients/geoserviceStac.ts";
import {
  temporalAggregationFor,
  timeReducerFromCollection,
  type TemporalAggregation,
  type TimeReducer,
} from "@/services/worker/utils/temporalAggregation.ts";
import type { StepContext } from "@/services/worker/types/service.ts";
import type { ClimateOpenEoConfig } from "../climateOpenEo/schemas/config.ts";
import { rollingPeriodOf, temporalExtentFromPeriod } from "@/services/worker/utils/period.ts";
import { buildOpenEoJobBody } from "./utils/buildJob.ts";
import { partitionAreaFeatures } from "./utils/areaFeatures.ts";

/**
 * The time step that brings the dataset to the step's period type: dekads or days rolled up to
 * weeks or months. Only a data element mapped in CAPS gets one; a named export delivers at the
 * dataset's own period type. Reduces as the dataset's CF `cell_methods` say (sum for rainfall
 * totals), else by mean.
 */
async function resolveTemporalAggregation(
  ctx: StepContext,
  config: ClimateOpenEoConfig
): Promise<{ temporal: TemporalAggregation; timeReducer: TimeReducer | null }> {
  if (config.exportId !== undefined) {
    return { temporal: { kind: "none" }, timeReducer: null };
  }
  const source = await getGeoserviceDatasetPeriodType(config.datasetId);
  const temporal = temporalAggregationFor(source, config.period.periodType);
  if (temporal.kind === "none") {
    return { temporal, timeReducer: null };
  }
  let timeReducer: TimeReducer | null = null;
  try {
    const collection = await getStacCollection(config.datasetId);
    if (collection === null) {
      throw new Error("The dataset is not in geoservice's STAC catalog");
    }
    timeReducer = timeReducerFromCollection(collection);
  } catch (err) {
    await ctx.log("WARN", "Could not read the dataset's cell methods; rolling up by mean", {
      datasetId: config.datasetId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  await ctx.log("INFO", "Rolling the dataset up to the step's period type", {
    sourcePeriodType: source,
    periodType: config.period.periodType,
    reducer: timeReducer ?? "mean",
  });
  return { temporal, timeReducer };
}

export const climateOpenEoCreate: StepHandler = {
  async execute(ctx) {
    const parsed = climateOpenEoConfigSchema.safeParse(ctx.handlerConfig);
    if (!parsed.success) {
      await ctx.log("ERROR", `Invalid handler config: ${parsed.error.message}`);
      throw new Error("Invalid climateOpenEoCreate config");
    }
    const config = parsed.data;
    const temporalExtent = temporalExtentFromPeriod(config.period);

    await ctx.log("INFO", "Starting Open Geo Service job creation", {
      datasetId: config.datasetId,
      period: config.period,
      temporalExtent,
      rolling: rollingPeriodOf(config.period) !== null,
    });

    const { temporal, timeReducer } = await resolveTemporalAggregation(ctx, config);

    const orgUnitsTask = await ctx.tasks.startTask("get-org-units", {
      orgUnit: config.orgUnit,
    });
    let geometries;
    try {
      const geoJSON = await getOrgUnitsGeoJSON({ ctx, config: config.orgUnit });
      const { areas, withoutGeometry, nonArea } = partitionAreaFeatures(geoJSON.features);
      if (withoutGeometry.length > 0) {
        await ctx.log("WARN", "Skipping organisation units without geometry", {
          skippedOrgUnitIds: withoutGeometry.map((f) => f.properties.id),
          skippedCount: withoutGeometry.length,
        });
      }
      if (nonArea.length > 0) {
        await ctx.log(
          "WARN",
          "Skipping organisation units that are not areas (e.g. facility points); area-weighted aggregation needs polygons",
          {
            skippedOrgUnits: nonArea.map((f) => ({
              id: f.properties.id,
              name: f.properties.displayName,
              geometryType: f.geometry?.type,
            })),
            skippedCount: nonArea.length,
          }
        );
      }
      geometries = {
        type: "FeatureCollection" as const,
        features: areas,
      };
      await orgUnitsTask.succeed({
        featureCount: geoJSON.features.length,
        processableCount: areas.length,
        skippedCount: withoutGeometry.length + nonArea.length,
        skippedWithoutGeometryCount: withoutGeometry.length,
        skippedNonAreaCount: nonArea.length,
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await orgUnitsTask.fail(error);
      throw error;
    }

    if (geometries.features.length === 0) {
      throw new Error(
        "No organisation units with an area (Polygon or MultiPolygon) to aggregate. " +
          "Points such as facilities cannot be area-weighted; select a level with boundaries."
      );
    }

    const jobBody = buildOpenEoJobBody({
      config,
      geometries,
      temporalExtent,
      title: `CAPS climate download ${ctx.stepExecution.id}`,
      temporal,
      timeReducer,
    });

    const createTask = await ctx.tasks.startTask("create-openeo-job", {
      datasetId: config.datasetId,
      featureCount: geometries.features.length,
      temporalExtent,
    });
    let jobId: string;
    try {
      const job = await createOpenEoJob(jobBody);
      jobId = job.id;
      await createTask.succeed({ jobId });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await createTask.fail(error);
      throw error;
    }

    const startTask = await ctx.tasks.startTask("start-openeo-job", { jobId });
    try {
      await startOpenEoJob(jobId);
      await startTask.succeed({ jobId });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await startTask.fail(error);
      throw error;
    }

    await ctx.log("INFO", "Open Geo Service job created and started", {
      jobId,
      temporalExtent,
    });

    return { jobId, temporalExtent };
  },
};
