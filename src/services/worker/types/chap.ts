import type { components } from "~types/chap";

export type MakePredictionRequest = components["schemas"]["MakePredictionRequest"];
export type JobResponse = components["schemas"]["JobResponse"];
export type JobDescription = components["schemas"]["JobDescription"];
export type PredictionResultData = components["schemas"]["PredictionEntry"];
export type PredictionSetupRead = components["schemas"]["PredictionSetupRead"];
export type RunPredictionSetupRequest = components["schemas"]["RunPredictionSetupRequest"];
export type DatasetMakeRequest = components["schemas"]["DatasetMakeRequest"];
export type ImportSummaryResponse = components["schemas"]["ImportSummaryResponse"];

/** POST /v1/analytics/create-backtests (not in the generated types yet). */
export type MakeBacktestsRequest = {
  name: string;
  datasetId: number;
  modelIds: Array<number | string>;
  targetColumn?: string;
  nPeriods?: number;
  nSplits?: number;
  stride?: number;
  nRetrain?: number;
  futureWeatherProvider?: string;
};

export type MakeBacktestsResponse = {
  specificationId: number;
  jobs: Array<{ configuredModelId: number; jobId: string }>;
};
