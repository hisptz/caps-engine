import { z } from "zod";
import { capsField } from "@/shared/handlers/fields.ts";
import { optionalOrgUnitConfigSchema } from "@/services/worker/schemas/orgUnit.ts";
import { dailyRollupSchema } from "@/services/worker/utils/datasetColumns.ts";
import { geoserviceJobPollingSchema } from "@/services/worker/utils/geoserviceJobs.ts";
import { climatePeriodSchema } from "../../climateOpenEo/schemas/config.ts";

/** How the grid cells within an area become one value; Open Geo Service's own list */
export const spatialMethodSchema = z.enum(["mean", "min", "max", "sum", "median"]);

/** Open Geo Service's rule for ids that appear in a URL */
export const GEOSERVICE_TABLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,127}$/;

export const geoserviceTableSchema = z.object({
  tableId: z.string().regex(GEOSERVICE_TABLE_ID_PATTERN, {
    message: "Use lower-case letters, digits, _ and -, starting with a letter",
  }),
  name: z.string().min(1).optional(),
  /** Ingested Open Geo Service dataset the values come from */
  datasetId: z.string().min(1),
  /** Feature collection the values are reported on, e.g. districts */
  collection: z.string().min(1),
  method: spatialMethodSchema.default("mean"),
  /** Also kept in DHIS2: a later data upload step stores these values */
  dhis2: z
    .object({
      dataElementId: capsField(z.string().min(1), "dataElement"),
      /** How daily values become the period's value; unused when the dataset is not daily */
      dailyRollup: dailyRollupSchema.default("mean"),
    })
    .optional(),
});

export const geoserviceTableSaveConfigSchema = z
  .object({
    tables: z
      .array(geoserviceTableSchema)
      .min(1)
      .refine((tables) => new Set(tables.map((t) => t.tableId)).size === tables.length, {
        message: "Each table may only be listed once",
      }),
    period: capsField(climatePeriodSchema.meta({ title: "Period" }), "climatePeriod"),
    /** Org units whose values go to DHIS2; every feature of the collection otherwise */
    orgUnit: optionalOrgUnitConfigSchema.optional(),
    polling: geoserviceJobPollingSchema,
  })
  .refine(({ tables, period }) => period.periodType !== "daily" || tables.every((t) => !t.dhis2), {
    message: "Values are kept in DHIS2 per week or month, not per day",
    path: ["period"],
  });

export type GeoserviceTable = z.infer<typeof geoserviceTableSchema>;
export type GeoserviceTableSaveConfig = z.infer<typeof geoserviceTableSaveConfigSchema>;

/** A run or schedule may cover other periods; what it leaves out comes from the step. */
export const geoserviceTableSaveContextSchema = z.object({
  period: climatePeriodSchema.optional(),
});
