import type { StepHandler } from "@/services/worker/types/service.ts";
import { countDataValues } from "@/services/worker/services/handlers/dhis2DataCheck/utils/countValues.ts";
import { resolveOrgUnitsWithTask } from "@/services/worker/utils/orgUnitSelection.ts";
import { resolveDataCheckPeriods } from "@/services/worker/services/handlers/dhis2DataCheck/utils/periods.ts";
import { dhis2DataCheckConfigSchema } from "@/services/worker/services/handlers/dhis2DataCheck/schemas/config.ts";

export type Dhis2DataCheckOutput = {
  /** Data element × org unit × period combinations with at least one value */
  found: number;
  /** Every combination asked for */
  expected: number;
  /** found / expected, as a percentage with one decimal */
  completeness: number;
  periods: string[];
  orgUnitCount: number;
};

export { completenessPercent } from "@/services/worker/services/handlers/dhis2DataCheck/utils/countValues.ts";

/**
 * Handler: dhis2-data-check
 *
 * Answers "is the data already in DHIS2?": counts which of the chosen data elements have a value
 * for each org unit and period, reading the values as entered (dataValueSets), not analytics,
 * which lags until analytics runs. Finding nothing is an answer, not an error: the step succeeds
 * and reports 0, so a connector can decide what to do (e.g. fetch the data first).
 *
 * Config: { dataElements, orgUnit, period, chunkOrgUnits }
 *
 * Output: { found, expected, completeness, periods, orgUnitCount }
 */
export const dhis2DataCheck: StepHandler = {
  async execute(ctx) {
    const parsed = dhis2DataCheckConfigSchema.safeParse(ctx.handlerConfig ?? {});
    if (!parsed.success) {
      throw new Error(`Invalid dhis2-data-check handlerConfig: ${parsed.error.message}`);
    }
    const config = parsed.data;

    const orgUnits = await resolveOrgUnitsWithTask(ctx, config.orgUnit);
    const periods = resolveDataCheckPeriods(config.period);
    const task = await ctx.tasks.startTask("count-data-values", {
      dataElements: config.dataElements.length,
      orgUnits: orgUnits.length,
      periods,
    });

    let count;
    try {
      count = await countDataValues({
        dataElements: config.dataElements,
        orgUnits,
        periods,
        chunkOrgUnits: config.chunkOrgUnits,
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await task.fail(error);
      throw error;
    }

    const result: Dhis2DataCheckOutput = {
      ...count,
      periods,
      orgUnitCount: orgUnits.length,
    };

    await task.succeed(result);
    await ctx.log("INFO", "Data check complete", {
      found: result.found,
      expected: result.expected,
      completeness: result.completeness,
      periods,
    });
    return result;
  },
};
