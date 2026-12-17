import { DateTime } from "luxon";
import { z } from "zod";
import { orgUnitConfigSchema } from "@/services/worker/schemas/orgUnit.ts";
import { yearCheckPeriodSchema } from "@/services/worker/services/handlers/dhis2DataCheck/schemas/config.ts";
import {
  countDataValues,
  type DataValueCount,
} from "@/services/worker/services/handlers/dhis2DataCheck/utils/countValues.ts";
import { resolveDataCheckPeriods } from "@/services/worker/services/handlers/dhis2DataCheck/utils/periods.ts";
import {
  fixedPullPeriodSchema,
  pullPeriodTypeSchema,
  relativePullPeriodSchema,
} from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { resolveOrgUnitIds } from "@/services/worker/utils/orgUnitSelection.ts";
import type { RunPeriodRange } from "@/shared/pipeline/runPeriod.ts";

// ============================================================
// Connector checks
// A question a connector answers when it runs, instead of (or as well as) a rule over the
// source's step results. Met = start the target ("yes"); not met = the otherwise pipeline ("no").
// ============================================================

const uidSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{10}$/, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

/**
 * The periods of the workflow run: its fixed range when it was started for one, otherwise the
 * latest finished period of this type (e.g. last month).
 */
const runCheckPeriodSchema = z
  .object({ mode: z.literal("run"), periodType: pullPeriodTypeSchema })
  .strict();

const checkPeriodSchema = z.discriminatedUnion("mode", [
  runCheckPeriodSchema,
  fixedPullPeriodSchema,
  relativePullPeriodSchema,
  yearCheckPeriodSchema,
]);

export type ConnectorCheckPeriod = z.infer<typeof checkPeriodSchema>;

/** Is the data in this DHIS2? Counts entered values, like the DHIS2 Data Check step. */
export const dhis2DataConnectorCheckSchema = z
  .object({
    type: z.literal("dhis2Data"),
    dataElements: z
      .array(uidSchema)
      .min(1, "Choose at least one data element")
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length, "Each data element can be listed once"),
    orgUnit: orgUnitConfigSchema,
    period: checkPeriodSchema,
    /** The answer is yes when at least this share of the values is there */
    minCompleteness: z.number().min(0).max(100).default(100),
    chunkOrgUnits: z.number().int().min(1).max(500).default(50),
  })
  .strict();

export const connectorCheckSchema = z.discriminatedUnion("type", [dhis2DataConnectorCheckSchema]);

export type ConnectorCheck = z.infer<typeof connectorCheckSchema>;

export type ConnectorCheckResult = DataValueCount & {
  periods: string[];
  orgUnitCount: number;
  minCompleteness: number;
  met: boolean;
};

/** The periods a check covers, given the workflow run's fixed range if it has one. */
export function resolveCheckPeriods(
  period: ConnectorCheckPeriod,
  runPeriod: RunPeriodRange | null,
  now: DateTime = DateTime.utc()
): string[] {
  if (period.mode !== "run") {
    return resolveDataCheckPeriods(period, now);
  }
  if (runPeriod && runPeriod.periodType === period.periodType) {
    return resolveDataCheckPeriods({ mode: "fixed", ...runPeriod }, now);
  }
  return resolveDataCheckPeriods(
    { mode: "relative", periodType: period.periodType, count: 1, offset: 1 },
    now
  );
}

export type ConnectorCheckDeps = {
  resolveOrgUnits: typeof resolveOrgUnitIds;
  countValues: typeof countDataValues;
};

const defaultDeps: ConnectorCheckDeps = {
  resolveOrgUnits: resolveOrgUnitIds,
  countValues: countDataValues,
};

/** Answer the check. Throws when it cannot be answered (DHIS2 unreachable, bad org units, …). */
export async function runConnectorCheck(
  check: ConnectorCheck,
  args: { runPeriod: RunPeriodRange | null; now?: DateTime },
  deps: ConnectorCheckDeps = defaultDeps
): Promise<ConnectorCheckResult> {
  const orgUnits = await deps.resolveOrgUnits(check.orgUnit);
  const periods = resolveCheckPeriods(check.period, args.runPeriod, args.now);
  const count = await deps.countValues({
    dataElements: check.dataElements,
    orgUnits,
    periods,
    chunkOrgUnits: check.chunkOrgUnits,
  });
  return {
    ...count,
    periods,
    orgUnitCount: orgUnits.length,
    minCompleteness: check.minCompleteness,
    met: count.expected > 0 && count.completeness >= check.minCompleteness,
  };
}

/** Explains why a stored check cannot be used, or returns null when it can. */
export function validateConnectorCheck(check: unknown): string | null {
  const parsed = connectorCheckSchema.safeParse(check);
  return parsed.success ? null : parsed.error.issues.map((i) => i.message).join("; ");
}
