import { z } from "zod";
import { orgUnitConfigSchema } from "@/services/worker/schemas/orgUnit.ts";
import { CALCULATION_METHOD_VALUES } from "@/services/worker/utils/statistics.ts";
import { MAX_YEAR_OFFSET, MIN_YEAR_OFFSET } from "@/services/worker/utils/periods.ts";

// ============================================================
// Config schema
// ============================================================

const CalculationMethodSchema = z.enum(CALCULATION_METHOD_VALUES);

export const THRESHOLD_PERIOD_TYPES = [
  "Monthly",
  "Weekly",
  "Quarterly",
  "BiMonthly",
  "SixMonthly",
] as const;

const thresholdPeriodCommon = {
  periodType: z.enum(THRESHOLD_PERIOD_TYPES),
  yearsToInclude: z.number().int().positive().default(5),
};

/**
 * The years to generate thresholds for, either a fixed list (configs saved before relative
 * years have no `mode`) or one year counted from the run date: 0 = this year, 1 = next year.
 */
export const thresholdPeriodSchema = z.union([
  z.object({
    mode: z.literal("fixed").optional(),
    years: z.array(z.string().regex(/^\d{4}$/, "Use a 4-digit year")).min(1),
    ...thresholdPeriodCommon,
  }),
  z.object({
    mode: z.literal("relative"),
    yearOffset: z.number().int().min(MIN_YEAR_OFFSET).max(MAX_YEAR_OFFSET),
    ...thresholdPeriodCommon,
  }),
]);

export type ThresholdPeriod = z.infer<typeof thresholdPeriodSchema>;

const ThresholdOutputSpecSchema = z.object({
  calculationMethod: CalculationMethodSchema,
  outputDataElementId: z.string(),
});

export const thresholdGenerationConfigSchema = z
  .object({
    orgUnit: orgUnitConfigSchema,
    period: thresholdPeriodSchema,
    dataElementIds: z.array(z.string()).min(1),
    aggregationType: z.string().default("SUM"),
    calculationMethod: CalculationMethodSchema.default("mean + 2SD").optional(),
    outputDataElementId: z.string().optional(),
    outputs: z.array(ThresholdOutputSpecSchema).min(1).optional(),
  })
  .superRefine((data, ctx) => {
    const hasOutputs = data.outputs !== undefined && data.outputs.length > 0;

    if (hasOutputs) {
      const methods = data.outputs!.map((o) => o.calculationMethod);
      if (new Set(methods).size !== methods.length) {
        ctx.addIssue({
          code: "custom",
          message: "outputs must not contain duplicate calculationMethod values",
          path: ["outputs"],
        });
      }
      return;
    }

    if (!data.outputDataElementId) {
      ctx.addIssue({
        code: "custom",
        message: "outputDataElementId is required when outputs is not provided",
        path: ["outputDataElementId"],
      });
    }
  });

export type ThresholdGenerationConfig = z.infer<typeof thresholdGenerationConfigSchema>;

export type ThresholdOutputSpec = z.infer<typeof ThresholdOutputSpecSchema>;

export const thresholdGenerationContextSchema = z.object({
  orgUnit: orgUnitConfigSchema,
  period: thresholdPeriodSchema,
});
