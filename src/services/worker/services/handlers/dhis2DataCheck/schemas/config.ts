import { z } from "zod";
import { capsField } from "@/shared/handlers/fields.ts";
import { orgUnitConfigSchema } from "@/services/worker/schemas/orgUnit.ts";
import {
  fixedPullPeriodSchema,
  pullPeriodTypeSchema,
  relativePullPeriodSchema,
} from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { MAX_YEAR_OFFSET, MIN_YEAR_OFFSET } from "@/services/worker/utils/periods.ts";

const uidSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{10}$/, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

/**
 * Every week or month of one calendar year, counted from the run date: -1 = last year,
 * 0 = this year, 1 = next year. Weeks are the ISO weeks of that week-year.
 */
export const yearCheckPeriodSchema = z.object({
  mode: z.literal("year"),
  periodType: pullPeriodTypeSchema,
  yearOffset: z.number().int().min(MIN_YEAR_OFFSET).max(MAX_YEAR_OFFSET),
});

/** A pull's periods (fixed range, or the latest N), or a whole year. */
export const dataCheckPeriodSchema = capsField(
  z.discriminatedUnion("mode", [
    fixedPullPeriodSchema,
    relativePullPeriodSchema,
    yearCheckPeriodSchema,
  ]),
  "period"
);

export type DataCheckPeriod = z.infer<typeof dataCheckPeriodSchema>;

/**
 * What to look for: these data elements, for these org units and periods. The periods use the
 * same settings as a pull (fixed range, or e.g. "the last 1 month"), or a whole calendar year.
 */
export const dhis2DataCheckConfigSchema = z.object({
  dataElements: capsField(
    z
      .array(uidSchema)
      .min(1, "Choose at least one data element")
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length, "Each data element can be listed once"),
    "dataElement"
  ),
  orgUnit: orgUnitConfigSchema,
  period: dataCheckPeriodSchema,
  /** Org units per request to DHIS2 */
  chunkOrgUnits: z.number().int().min(1).max(500).default(50),
});

export type Dhis2DataCheckConfig = z.infer<typeof dhis2DataCheckConfigSchema>;
