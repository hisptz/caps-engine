import { z } from "zod";
import { orgUnitConfigSchema } from "@/services/worker/schemas/orgUnit.ts";
import { pullPeriodSchema } from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { datasetColumnsSchema } from "@/services/worker/utils/datasetColumns.ts";

export const chapDatasetCreateConfigSchema = z.object({
  /** Dataset name in CHAP; the run date is added so each rebuild is told apart */
  name: z.string().min(1),
  /** Periods the dataset covers. A fixed-range workflow run replaces it with its own range. */
  period: pullPeriodSchema,
  /** Org units the dataset covers; those without a boundary are left out */
  orgUnit: orgUnitConfigSchema,
  /** The dataset's columns and where each is read from */
  columns: datasetColumnsSchema,
});

export type ChapDatasetCreateConfig = z.infer<typeof chapDatasetCreateConfigSchema>;

export const chapDatasetCreateContextSchema = z.object({
  period: pullPeriodSchema,
});
