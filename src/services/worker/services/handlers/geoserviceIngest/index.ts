import { StepPermanentError, type StepHandler } from "@/services/worker/types/service.ts";
import {
  requirePeriodType,
  runGeoserviceJobs,
  type GeoserviceJob,
} from "@/services/worker/utils/geoserviceJobs.ts";
import { temporalExtentFromPeriod } from "@/services/worker/utils/period.ts";
import {
  coverageOf,
  endsBefore,
  listGeoserviceDataSources,
  sourcePeriod,
  startIngestion,
  type DatasetCoverage,
} from "@/shared/clients/geoserviceDatasets.ts";
import { listGeoserviceDatasets } from "@/shared/clients/geoservicePipelines.ts";
import { geoserviceIngestConfigSchema } from "./schemas/config.ts";

export type GeoserviceIngestOutput = {
  /** What each dataset holds now */
  datasets: Array<{ datasetId: string; ingested: boolean; coverage: DatasetCoverage | null }>;
  ingested: number;
};

/**
 * Handler: geoservice-ingest
 *
 * Makes sure Open Geo Service holds each dataset for the period, before later steps read it.
 * A dataset that already covers the period is left alone; otherwise CAPS asks for the period
 * (POST /ingestions) and waits. That is also the first ingestion: nothing has to be set up in
 * Open Geo Service beforehand, only the data source has to be one it offers.
 *
 * A source publishes with a delay, so a dataset may still end before the period does. That is
 * a warning, not a failure: the periods without data are left out of what is built from it.
 */
export const geoserviceIngest: StepHandler = {
  async execute(ctx) {
    const parsed = geoserviceIngestConfigSchema.safeParse(ctx.handlerConfig ?? {});
    if (!parsed.success) {
      throw new StepPermanentError(`Invalid geoservice-ingest config: ${parsed.error.message}`);
    }
    const { datasetIds, period, polling } = parsed.data;
    // From when the step started, so a rolling window stays put while the step waits
    const [start, end] = temporalExtentFromPeriod(period, ctx.stepExecution.startedAt ?? undefined);

    const plan = async (): Promise<GeoserviceJob[]> => {
      const [sources, datasets] = await Promise.all([
        listGeoserviceDataSources(),
        listGeoserviceDatasets(),
      ]);
      const jobs: GeoserviceJob[] = [];
      for (const datasetId of datasetIds) {
        const source = sources.find(({ id }) => id === datasetId);
        if (!source) {
          throw new StepPermanentError(`Open Geo Service has no data source "${datasetId}"`);
        }
        const periodType = requirePeriodType(datasetId, source.periodType);
        const range = {
          start: sourcePeriod(start, periodType)!,
          end: sourcePeriod(end, periodType)!,
        };
        const coverage = coverageOf(datasets, datasetId);
        if (coverage && coverage.start <= range.start && coverage.end >= range.end) {
          await ctx.log("INFO", "Dataset already covers the period", { datasetId, ...coverage });
          continue;
        }
        jobs.push({
          key: datasetId,
          input: { datasetId, ...range, before: coverage },
          start: () => startIngestion({ datasetId, ...range }),
        });
      }
      return jobs;
    };

    const done = await runGeoserviceJobs({ ctx, verb: "ingest", plan, polling });

    const datasets = await listGeoserviceDatasets();
    const output: GeoserviceIngestOutput = {
      datasets: datasetIds.map((datasetId) => ({
        datasetId,
        ingested: done.some(({ key }) => key === datasetId),
        coverage: coverageOf(datasets, datasetId),
      })),
      ingested: done.length,
    };
    for (const { datasetId, coverage } of output.datasets) {
      if (coverage && endsBefore(coverage, end)) {
        await ctx.log("WARN", "The source has no data yet for the end of the period", {
          datasetId,
          coveredUntil: coverage.end,
          periodEnd: end,
        });
      }
    }
    return output;
  },
};
