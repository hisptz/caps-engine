import path from "node:path";
import { chunk } from "lodash-es";
import { z } from "zod";
import type { AxiosInstance } from "axios";
import { type StepContext, type StepHandler } from "@/services/worker/types/service.ts";
import { env } from "@/shared/utils/env.ts";
import { createRouteClient, describeRouteError, dhis2RestClient } from "@/shared/clients/dhis.ts";
import { StepError } from "@/shared/utils/error.ts";
import { analyticsUpTo, type AnalyticsSystemInfo } from "@/shared/utils/sourceAnalytics.ts";
import { resolveOrgUnitsWithTask } from "@/services/worker/utils/orgUnitSelection.ts";
import { uniqueDataValueSetFilename } from "@/services/worker/utils/dataValueSetFile.ts";
import {
  resolvedPullConfigSchema,
  pullItemTarget,
  type Dhis2InstancePullConfig,
} from "./schemas/config.ts";
import { parsePeriodId, periodEnd, resolvePullPeriods } from "./utils/periods.ts";
import { COMBO_FIELDS, toComboMeta, type ComboMeta } from "./utils/categoryCombos.ts";
import { dxItems, planItems, type ItemPlan } from "./utils/itemPlans.ts";
import { chunkKey, createChunkCache, sweepOldChunkFolders } from "./utils/chunkCache.ts";
import { isOpenForPeriod, matchOrgUnits, orgUnitsById } from "./utils/orgUnits.ts";

type SourceSystemInfo = AnalyticsSystemInfo & {
  version?: string;
};

type PulledDataValue = {
  dataElement: string;
  period: string;
  orgUnit: string;
  /** Only for items pulled per option combo; totals go into staging's default. */
  categoryOptionCombo?: string;
  value: string;
};

export type Dhis2InstancePullOutput = {
  routeCode: string;
  filename: string;
  allowEmpty: true;
  count: number;
  /** Values written per staging data element. */
  counts: Record<string, number>;
  byOptionCombo: string[];
  periods: string[];
  orgUnits: number;
  skippedOrgUnits: string[];
  /** Staging org units closed (or not yet open) for some pulled periods; those values are left out. */
  closedOrgUnits: string[];
  sourceAnalyticsUpTo: string | null;
  sourceVersion: string | null;
};

const sourceDataValueSetSchema = z.object({
  dataValues: z
    .array(
      z.object({
        dataElement: z.string(),
        period: z.string(),
        orgUnit: z.string(),
        categoryOptionCombo: z.string().optional(),
        value: z.union([z.string(), z.number()]).transform(String),
      })
    )
    .default([]),
});

type IdList = { id: string }[];

const DX_ITEMS_PER_REQUEST = 50;

/**
 * Org unit IDs (or codes) per lookup when matching org units. Lookups return a few short fields,
 * so they can be much larger than download chunks; 500 IDs keep the URL around 6 KB.
 */
const ORG_UNITS_PER_LOOKUP = 500;

/** Folder under OUTPUTS_DIR holding downloaded chunks until the step's file is written. */
const CHUNK_CACHE_DIR = "dhis2-instance-pull-chunks";
/** Saved chunks untouched for this long belong to runs nobody retried; each pull deletes them. */
const CHUNK_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

async function findMissingIds(
  client: AxiosInstance,
  resource: "dataElements" | "organisationUnits",
  ids: string[],
  batchSize: number
): Promise<string[]> {
  const found = new Set<string>();
  for (const batch of chunk(ids, batchSize)) {
    const response = await client.get<Record<string, IdList>>(`${resource}.json`, {
      params: { filter: `id:in:[${batch.join(",")}]`, fields: "id", paging: "false" },
    });
    for (const { id } of response.data[resource] ?? []) {
      found.add(id);
    }
  }
  return ids.filter((id) => !found.has(id));
}

/** Category combos of the data elements `ids` on `client`, looked up 50 at a time. */
async function findCategoryCombos(
  client: AxiosInstance,
  ids: string[]
): Promise<Map<string, ComboMeta>> {
  const found = new Map<string, ComboMeta>();
  for (const batch of chunk([...new Set(ids)], 50)) {
    const response = await client.get<{ dataElements?: Array<{ id: string }> }>(
      "dataElements.json",
      { params: { filter: `id:in:[${batch.join(",")}]`, fields: COMBO_FIELDS, paging: "false" } }
    );
    for (const dataElement of response.data.dataElements ?? []) {
      found.set(dataElement.id, toComboMeta(dataElement));
    }
  }
  return found;
}

async function runPreflight(
  ctx: StepContext,
  config: Dhis2InstancePullConfig,
  source: AxiosInstance,
  periods: string[]
): Promise<{
  /** Staging org unit ID for each source org unit ID to pull. */
  stagingOrgUnitBySource: Map<string, string>;
  skippedOrgUnits: string[];
  /** Periods each staging org unit is closed for; values for them are left out. */
  closedPeriods: Map<string, Set<string>>;
  sourceVersion: string | null;
  sourceAnalyticsUpTo: string | null;
  plans: ItemPlan[];
}> {
  const { routeCode } = config;
  const task = await ctx.tasks.startTask("preflight", { routeCode, periods: periods.length });
  try {
    let info: SourceSystemInfo;
    try {
      await source.get("me.json", { params: { fields: "id" } });
      info = (await source.get<SourceSystemInfo>("system/info.json")).data;
    } catch (err) {
      throw new StepError("Source instance route is not usable", {
        source: "dhis2-route",
        routeCode,
        description: describeRouteError(err, routeCode),
      });
    }

    const stagingCombos = await findCategoryCombos(
      dhis2RestClient,
      config.items.map(pullItemTarget)
    );
    let sourceCombos: Map<string, ComboMeta>;
    try {
      sourceCombos = await findCategoryCombos(
        source,
        config.items.filter((item) => item.fromType === "DATA_ELEMENT").map((item) => item.from)
      );
    } catch (err) {
      throw new StepError("Could not read data elements on the source instance", {
        source: "dhis2-route",
        routeCode,
        description: describeRouteError(err, routeCode),
      });
    }
    const { plans, problems, missingTargets } = planItems(
      config.items,
      stagingCombos,
      sourceCombos
    );
    const missingStagingOrgUnits = config.orgUnit.ids?.length
      ? await findMissingIds(dhis2RestClient, "organisationUnits", config.orgUnit.ids, 50)
      : [];
    if (missingTargets.length > 0 || missingStagingOrgUnits.length > 0) {
      throw new StepError("Pull targets are missing on staging", {
        source: "dhis2",
        description:
          "Pick existing staging data elements for those items in the step, and check the org unit selection.",
        missingDataElements: missingTargets,
        missingOrgUnits: missingStagingOrgUnits,
      });
    }
    if (problems.length > 0) {
      throw new StepError("Some items can't be written into their staging data elements", {
        source: "dhis2",
        description:
          "Edit the step: pick a different staging data element for these items, as each item's reason says.",
        items: problems,
      });
    }

    const stagingOrgUnits = await resolveOrgUnitsWithTask(ctx, config.orgUnit);
    const byCode = config.orgUnitMatch === "code";
    const stagingUnits = await orgUnitsById(dhis2RestClient, stagingOrgUnits, ORG_UNITS_PER_LOOKUP);
    const codes = byCode
      ? new Map(
          [...stagingUnits.values()].flatMap((unit) =>
            unit.code ? [[unit.id, unit.code] as const] : []
          )
        )
      : undefined;
    let matched: Awaited<ReturnType<typeof matchOrgUnits>>;
    try {
      matched = await matchOrgUnits(source, stagingOrgUnits, ORG_UNITS_PER_LOOKUP, codes);
    } catch (err) {
      throw new StepError("Could not check org units on the source instance", {
        source: "dhis2-route",
        routeCode,
        description: describeRouteError(err, routeCode),
      });
    }
    const { stagingBySource: stagingOrgUnitBySource, unmatched: skippedOrgUnits } = matched;
    const withoutCode = codes ? stagingOrgUnits.filter((id) => !codes.has(id)) : [];
    if (stagingOrgUnitBySource.size === 0) {
      throw new StepError(
        byCode
          ? "None of the selected org units have a matching code on the source instance"
          : "None of the selected org units exist on the source instance",
        {
          source: "dhis2-route",
          routeCode,
          missingOrgUnits: skippedOrgUnits,
          ...(byCode ? { withoutCode } : {}),
        }
      );
    }
    if (skippedOrgUnits.length > 0) {
      await ctx.log(
        "WARN",
        byCode
          ? "Some org units have no matching code on the source instance and were skipped"
          : "Some org units don't exist on the source instance and were skipped",
        {
          count: skippedOrgUnits.length,
          orgUnits: skippedOrgUnits.slice(0, 50),
          ...(byCode ? { withoutCode: withoutCode.length } : {}),
        }
      );
    }

    // DHIS2 rejects the whole import if any value falls outside its org unit's open dates.
    const periodStarts = periods.map(
      (period) => [period, parsePeriodId(period, config.period.periodType).toISODate()!] as const
    );
    const closedPeriods = new Map<string, Set<string>>();
    for (const [sourceId, stagingId] of stagingOrgUnitBySource) {
      const unit = stagingUnits.get(stagingId);
      const closed = periodStarts.filter(([, start]) => !isOpenForPeriod(unit, start));
      if (closed.length === periods.length) {
        stagingOrgUnitBySource.delete(sourceId);
      }
      if (closed.length > 0) {
        closedPeriods.set(stagingId, new Set(closed.map(([period]) => period)));
      }
    }
    if (closedPeriods.size > 0) {
      await ctx.log(
        "WARN",
        "Some org units are closed on staging for some of the pulled periods; their values for those periods are left out",
        {
          count: closedPeriods.size,
          orgUnits: [...closedPeriods].slice(0, 50).map(([id, closed]) => ({
            id,
            openingDate: stagingUnits.get(id)?.openingDate ?? null,
            closedDate: stagingUnits.get(id)?.closedDate ?? null,
            periods: [...closed],
          })),
        }
      );
    }
    if (stagingOrgUnitBySource.size === 0) {
      throw new StepError("All matched org units are closed on staging for the pulled periods", {
        source: "dhis2",
        description:
          "Pick other org units or periods, or update the org units' opening and closed dates on staging.",
        closedOrgUnits: [...closedPeriods.keys()],
      });
    }

    const lastGenerated = analyticsUpTo(info);
    const lastPeriod = periods[periods.length - 1]!;
    if (!lastGenerated) {
      await ctx.log("WARN", "The source instance didn't report when its analytics last ran");
    } else if (
      periodEnd(lastPeriod, config.period.periodType).toMillis() > Date.parse(lastGenerated)
    ) {
      await ctx.log(
        "WARN",
        "The source's analytics are older than the end of the pulled periods; recent values may be missing or partial",
        { analyticsUpTo: lastGenerated, lastPeriod }
      );
    }

    await task.succeed({
      sourceVersion: info.version ?? null,
      analyticsUpTo: lastGenerated,
      orgUnits: stagingOrgUnitBySource.size,
      orgUnitMatch: config.orgUnitMatch,
      skippedOrgUnits: skippedOrgUnits.length,
      closedOrgUnits: closedPeriods.size,
      byOptionCombo: plans.filter((p) => p.mode === "combos").map((p) => p.target),
    });
    return {
      stagingOrgUnitBySource,
      skippedOrgUnits,
      closedPeriods,
      sourceVersion: info.version ?? null,
      sourceAnalyticsUpTo: lastGenerated,
      plans,
    };
  } catch (err) {
    await task.fail(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }
}

/**
 * Handler: dhis2-instance-pull
 *
 * Pulls aggregate data for the configured data items from a source DHIS2 instance, through a
 * `caps-src-` route on staging, and writes it as a DataValueSet file for `dhis2-data-upload`.
 * Source IDs are rewritten to their staging data elements (and option combos) and org units.
 *
 *   1. Preflight: the route works, target data elements and org units exist on staging,
 *      each item's option combos line up (see `planItems`: per option combo when the staging
 *      data element has categories, the total when it has none), each staging org unit has a
 *      source org unit with the same ID, or the same code when `orgUnitMatch` is "code"
 *      (unmatched ones are skipped with a warning), which periods each staging org unit is
 *      open for (values outside its opening/closed dates are left out with a warning, as
 *      DHIS2 would reject the whole import), and the source's analytics are recent enough
 *      (warning only).
 *   2. Download `analytics/dataValueSet` (unrounded) in chunks of periods × org units × items,
 *      one task each, with `DE.COC` operands in `dx` for items pulled per option combo.
 *      Each downloaded chunk is saved under OUTPUTS_DIR, so a retry of the step downloads only
 *      the chunk that failed and the ones after it.
 *   3. Write one DataValueSet file to OUTPUTS_DIR and delete the saved chunks. Chunks of runs
 *      that failed and weren't retried within 7 days are deleted by the next pull.
 *
 * Output: Dhis2InstancePullOutput — `filename` feeds dhis2-data-upload.
 */
export const dhis2InstancePull: StepHandler = {
  async execute(ctx) {
    const parsed = resolvedPullConfigSchema.safeParse(ctx.handlerConfig);
    if (!parsed.success) {
      throw new Error(`Invalid dhis2-instance-pull handlerConfig: ${parsed.error.message}`);
    }
    const config = parsed.data;
    const { routeCode } = config;
    const source = createRouteClient(routeCode);
    const periods = resolvePullPeriods(config.period);

    await ctx.log("INFO", "Pulling data from source instance", {
      routeCode,
      items: config.items.length,
      firstPeriod: periods[0],
      lastPeriod: periods[periods.length - 1],
      periods: periods.length,
    });

    const {
      stagingOrgUnitBySource,
      skippedOrgUnits,
      closedPeriods,
      sourceVersion,
      sourceAnalyticsUpTo,
      plans,
    } = await runPreflight(ctx, config, source, periods);

    const totalTarget = new Map<string, string>();
    const comboTarget = new Map<string, { target: string; combo: string }>();
    for (const plan of plans) {
      if (plan.mode === "total") {
        totalTarget.set(plan.from, plan.target);
      } else {
        for (const [sourceCombo, stagingCombo] of plan.stagingComboBySource) {
          comboTarget.set(`${plan.from}.${sourceCombo}`, {
            target: plan.target,
            combo: stagingCombo,
          });
        }
      }
    }
    const dxChunks = chunk(dxItems(plans), DX_ITEMS_PER_REQUEST);
    const periodChunks = chunk(periods, config.chunk.periods);
    const orgUnitChunks = chunk([...stagingOrgUnitBySource.keys()], config.chunk.orgUnits);
    const totalChunks = periodChunks.length * orgUnitChunks.length * dxChunks.length;
    const { executionId, stepId } = ctx.stepExecution;
    const cacheRoot = path.resolve(env.OUTPUTS_DIR, CHUNK_CACHE_DIR);
    const cache = createChunkCache(path.join(cacheRoot, `${executionId}_${stepId}`));
    try {
      const swept = await sweepOldChunkFolders(cacheRoot, CHUNK_CACHE_MAX_AGE_MS);
      if (swept > 0) {
        await ctx.log("INFO", "Deleted chunks saved by old runs that were never retried", {
          folders: swept,
        });
      }
    } catch (err) {
      await ctx.log("WARN", "Could not delete chunks saved by old runs", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    let reusedChunks = 0;

    const dataValues: PulledDataValue[] = [];
    const counts: Record<string, number> = Object.fromEntries(
      plans.map((plan) => [plan.target, 0])
    );
    let chunkNumber = 0;

    for (const periodChunk of periodChunks) {
      for (const orgUnitChunk of orgUnitChunks) {
        for (const dxChunk of dxChunks) {
          chunkNumber += 1;
          const key = chunkKey({ routeCode, dx: dxChunk, pe: periodChunk, ou: orgUnitChunk });
          const saved = sourceDataValueSetSchema.safeParse(await cache.read(key));
          const task = await ctx.tasks.startTask("download-chunk", {
            chunk: `${chunkNumber}/${totalChunks}`,
            periods: periodChunk,
            orgUnits: orgUnitChunk.length,
            items: dxChunk.length,
            ...(saved.success ? { reused: true } : {}),
          });
          try {
            let sourceValues = saved.success ? saved.data.dataValues : undefined;
            if (sourceValues) {
              reusedChunks += 1;
            } else {
              const params = new URLSearchParams();
              params.append("dimension", `dx:${dxChunk.join(";")}`);
              params.append("dimension", `pe:${periodChunk.join(";")}`);
              params.append("dimension", `ou:${orgUnitChunk.join(";")}`);
              params.append("skipRounding", "true");

              let raw: unknown;
              try {
                raw = (await source.get("analytics/dataValueSet.json", { params })).data;
              } catch (err) {
                throw new StepError("Source analytics request failed", {
                  source: "dhis2-route",
                  routeCode,
                  chunk: `${chunkNumber}/${totalChunks}`,
                  description: describeRouteError(err, routeCode),
                });
              }
              const response = sourceDataValueSetSchema.safeParse(raw ?? {});
              if (!response.success) {
                throw new Error(
                  `Source analytics returned an unexpected data value set: ${response.error.message}`
                );
              }
              sourceValues = response.data.dataValues;
              try {
                await cache.save(key, response.data);
              } catch (err) {
                // Only costs a re-download if the step is retried.
                await task.log("WARN", "Could not save the chunk for retries", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }

            let written = 0;
            let unmapped = 0;
            let closedValues = 0;
            let outsideRequest = 0;
            const requestedPeriods = new Set(periodChunk);
            const requestedOrgUnits = new Set(orgUnitChunk);
            for (const value of sourceValues) {
              // Keep only what this chunk asked for: a source may return more (other org units
              // or periods), which must not reach staging or, through a push, other instances.
              if (!requestedOrgUnits.has(value.orgUnit) || !requestedPeriods.has(value.period)) {
                outsideRequest += 1;
                continue;
              }
              const combo = value.categoryOptionCombo
                ? comboTarget.get(`${value.dataElement}.${value.categoryOptionCombo}`)
                : undefined;
              const target = combo?.target ?? totalTarget.get(value.dataElement);
              if (!target) {
                unmapped += 1;
                continue;
              }
              const orgUnit = stagingOrgUnitBySource.get(value.orgUnit);
              if (!orgUnit) {
                outsideRequest += 1;
                continue;
              }
              if (closedPeriods.get(orgUnit)?.has(value.period)) {
                closedValues += 1;
                continue;
              }
              dataValues.push({
                dataElement: target,
                period: value.period,
                orgUnit,
                // Totals carry whatever combo analytics reports; staging stores them under its default.
                ...(combo ? { categoryOptionCombo: combo.combo } : {}),
                value: value.value,
              });
              counts[target] = (counts[target] ?? 0) + 1;
              written += 1;
            }
            if (unmapped > 0) {
              await task.log("WARN", "Source returned values for items that weren't requested", {
                unmapped,
              });
            }
            if (outsideRequest > 0) {
              await task.log(
                "WARN",
                "Left out values for org units or periods that weren't requested",
                { outsideRequest }
              );
            }
            await task.succeed({
              values: written,
              ...(closedValues > 0 ? { leftOutClosedOrgUnits: closedValues } : {}),
            });
          } catch (err) {
            await task.fail(err instanceof Error ? err : new Error(String(err)));
            throw err;
          }
        }
      }
    }

    if (reusedChunks > 0) {
      await ctx.log("INFO", "Reused chunks downloaded by an earlier attempt", {
        reused: reusedChunks,
        downloaded: totalChunks - reusedChunks,
      });
    }

    if (dataValues.length === 0) {
      await ctx.log("WARN", "The source instance returned no values for the requested window", {
        routeCode,
        periods,
      });
    }

    const filename = uniqueDataValueSetFilename("dhis2-instance-pull");
    const filePath = path.resolve(env.OUTPUTS_DIR, filename);
    const writeTask = await ctx.tasks.startTask("write-file", { filePath });
    try {
      await Bun.write(filePath, JSON.stringify({ dataValues }));
      await writeTask.succeed({ filePath, count: dataValues.length });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      await writeTask.fail(error);
      throw error;
    }
    await cache.clear().catch(async (err: unknown) => {
      await ctx.log("WARN", "Could not delete the saved chunks", {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    const output: Dhis2InstancePullOutput = {
      routeCode,
      filename,
      allowEmpty: true,
      count: dataValues.length,
      counts,
      byOptionCombo: plans.filter((p) => p.mode === "combos").map((p) => p.target),
      periods,
      orgUnits: stagingOrgUnitBySource.size,
      skippedOrgUnits,
      closedOrgUnits: [...closedPeriods.keys()],
      sourceAnalyticsUpTo: sourceAnalyticsUpTo,
      sourceVersion: sourceVersion,
    };
    await ctx.log("INFO", "Source instance pull complete", {
      ...output,
      periods: periods.length,
      skippedOrgUnits: skippedOrgUnits.length,
    });
    return output;
  },
};
