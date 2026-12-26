import { z } from "zod";
import { capsField } from "@/shared/handlers/fields.ts";
import { geoserviceJobPollingSchema } from "@/services/worker/utils/geoserviceJobs.ts";
import { climatePeriodSchema } from "../../climateOpenEo/schemas/config.ts";

export const geoserviceIngestConfigSchema = z.object({
  datasetIds: z
    .array(z.string().min(1))
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Each dataset may only be listed once",
    })
    .meta({
      title: "Data sources",
      description: "Ids of Open Geo Service data sources, e.g. era5land_precipitation_daily.",
    }),
  period: capsField(climatePeriodSchema.meta({ title: "Period" }), "climatePeriod"),
  polling: geoserviceJobPollingSchema,
});

export type GeoserviceIngestConfig = z.infer<typeof geoserviceIngestConfigSchema>;

/** A run or schedule may cover other periods; what it leaves out comes from the step. */
export const geoserviceIngestContextSchema = z.object({
  period: climatePeriodSchema.optional(),
});
