import { StepPermanentError, type StepHandler } from "@/services/worker/types/service.ts";
import { createBacktests } from "@/services/worker/utils/chap.ts";
import { chapEvaluationCreateConfigSchema } from "./schemas/config.ts";

export type ChapEvaluationCreateOutput = {
  datasetId: number;
  specificationId: number;
  /** One CHAP job per model; chap-evaluation-poll waits for all of them */
  jobs: Array<{ configuredModelId: number; jobId: string }>;
  modelCount: number;
};

/** The dataset to evaluate: the config's, else the one the step before read. */
export function datasetIdFrom(configured: number | undefined, input: unknown): number | undefined {
  if (configured !== undefined) return configured;
  const fromInput = (input as { datasetId?: unknown } | null | undefined)?.datasetId;
  return typeof fromInput === "number" && Number.isInteger(fromInput) && fromInput > 0
    ? fromInput
    : undefined;
}

/**
 * Handler: chap-evaluation-create
 *
 * Starts the evaluations of several models on one stored dataset with one set of settings
 * (POST /v1/analytics/create-backtests), so their scores are comparable. CHAP queues one
 * job per model; the following chap-evaluation-poll step waits for all of them.
 *
 * Expected input (unless `datasetId` is configured): { datasetId: number }, as prediction-poll
 * with `readResult` gives after a chap-dataset-create step.
 *
 * Output: ChapEvaluationCreateOutput
 */
export const chapEvaluationCreate: StepHandler = {
  async execute(ctx) {
    const config = chapEvaluationCreateConfigSchema.parse(ctx.handlerConfig);
    const datasetId = datasetIdFrom(config.datasetId, ctx.input);
    if (datasetId === undefined) {
      throw new StepPermanentError(
        "No dataset to evaluate: set datasetId, or put this step after one that reads it " +
          "(prediction-poll with readResult after chap-dataset-create)."
      );
    }

    const request = {
      name: config.name,
      datasetId,
      modelIds: config.modelIds,
      targetColumn: config.targetColumn,
      nPeriods: config.nPeriods,
      nSplits: config.nSplits,
      stride: config.stride,
      nRetrain: config.nRetrain,
      futureWeatherProvider: config.futureWeatherProvider,
    };

    const task = await ctx.tasks.startTask("create-backtests", { request });
    let response;
    try {
      response = await createBacktests(request);
      await task.succeed(response);
    } catch (error) {
      await task.fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }

    const output: ChapEvaluationCreateOutput = {
      datasetId,
      specificationId: response.specificationId,
      jobs: response.jobs,
      modelCount: response.jobs.length,
    };
    await ctx.log("INFO", `CHAP is evaluating ${output.modelCount} models`, {
      datasetId,
      specificationId: output.specificationId,
      jobs: output.jobs,
    });
    return output;
  },
};
