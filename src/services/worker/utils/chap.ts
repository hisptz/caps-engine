import type {
  DatasetMakeRequest,
  ImportSummaryResponse,
  JobDescription,
  MakeBacktestsRequest,
  MakeBacktestsResponse,
  JobResponse,
  PredictionResultData,
  PredictionSetupRead,
  RunPredictionSetupRequest,
} from "@/services/worker/types/chap.ts";
import axios from "axios";
import { chapClient } from "@/shared/clients/chap.ts";

/**
 * GET /v1/crud/prediction-setups/{id}
 * Returns the setup a prediction step runs: model, org units, covariate sources,
 * period type and quantile targets, all copied from the evaluated backtest.
 */
export async function getPredictionSetup(predictionSetupId: number): Promise<PredictionSetupRead> {
  try {
    const response = await chapClient.get<PredictionSetupRead>(
      `v1/crud/prediction-setups/${predictionSetupId}`
    );
    return response.data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) {
      throw new Error(
        `Prediction setup ${predictionSetupId} no longer exists in CHAP. Pick another evaluation for this step.`,
        { cause: err }
      );
    }
    throw err;
  }
}

const RUN_ERROR_HINTS: Record<number, string> = {
  400: "The evaluation behind this setup was scored with a weather provider that cannot forecast (e.g. `observed`). Re-evaluate with a forecasting provider such as `climatology`.",
  404: "The prediction setup no longer exists in CHAP.",
  409: "The configured model for this setup has been archived in CHAP.",
  422: "CHAP rejected the request body; no observations were found for the configured org units and period window.",
};

/**
 * POST /v1/crud/prediction-setups/{id}/run
 * Runs a stored setup against freshly fetched observations and returns the job ID.
 * CHAP rejects unknown fields with 422, so the body carries nothing beyond the request type.
 */
export async function runPredictionSetup(
  predictionSetupId: number,
  request: RunPredictionSetupRequest
): Promise<JobResponse> {
  try {
    const response = await chapClient.post<JobResponse>(
      `v1/crud/prediction-setups/${predictionSetupId}/run`,
      request
    );
    return response.data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response) {
      const status = err.response.status;
      const detail = JSON.stringify(err.response.data);
      const hint = RUN_ERROR_HINTS[status] ?? "";
      throw new Error(
        `CHAP rejected prediction setup run (${status}): ${detail}${hint ? ` — ${hint}` : ""}`,
        { cause: err }
      );
    }
    throw err;
  }
}

/**
 * The status in a GET /v1/jobs/{job_id} response. CHAP up to 2.5 answers the bare status
 * string; later versions answer the whole JobDescription, with the status in `status`.
 */
export function jobStatusFromResponse(data: string | JobDescription): string {
  return typeof data === "string" ? data : data.status;
}

/**
 * GET /v1/jobs/{job_id}
 * Returns the current status string of a job, from either response shape.
 */
export async function getJobStatus(jobId: string): Promise<string> {
  const response = await chapClient.get<string | JobDescription>(`v1/jobs/${jobId}`);
  return jobStatusFromResponse(response.data);
}

/**
 * GET /v1/jobs/{job_id}/logs
 * The last `maxChars` of the log CHAP's worker captured for a job, or null when CHAP has none
 * or cannot be asked. Never throws: it only enriches error messages.
 */
export async function getJobLogTail(jobId: string, maxChars = 1500): Promise<string | null> {
  try {
    const response = await chapClient.get<string>(`v1/jobs/${jobId}/logs`);
    const logs = typeof response.data === "string" ? response.data.trim() : "";
    return logs ? logs.slice(-maxChars) : null;
  } catch {
    return null;
  }
}

/**
 * GET /jobs/{job_id} (full description via list endpoint filtered by ID)
 * Returns the full job description.
 */
export async function getJobDescription(jobId: string): Promise<JobDescription | null> {
  const response = await chapClient.get<JobDescription[]>("v1/jobs", {
    params: { ids: [jobId] },
  });
  return response.data[0] ?? null;
}

const DEFAULT_QUANTILES = ["0.1", "0.25", "0.5", "0.75", "0.9"];

/**
 * GET /v1/analytics/prediction-entry/{resultId}
 * Returns forecast rows for the requested quantiles (query matches CHAP OpenAPI).
 */
export async function getPredictionResult({
  resultId,
  quantiles = DEFAULT_QUANTILES,
}: {
  resultId: string;
  quantiles?: string[];
}): Promise<PredictionResultData[]> {
  const params = new URLSearchParams();
  for (const quantile of quantiles.length > 0 ? quantiles : DEFAULT_QUANTILES) {
    params.append("quantiles", quantile);
  }

  const response = await chapClient.get<PredictionResultData[]>(
    `v1/analytics/prediction-entry/${resultId}`,
    { params }
  );
  return response.data;
}

/**
 * POST /v1/analytics/make-dataset
 * Stores observations and polygons as a CHAP dataset. CHAP validates synchronously: org units
 * missing a column or a polygon are left out and listed in `rejected`; when none are left it
 * answers 400. The import itself is a background job, whose id is `id`.
 */
export async function makeDataset(request: DatasetMakeRequest): Promise<ImportSummaryResponse> {
  try {
    const response = await chapClient.post<ImportSummaryResponse>(
      "v1/analytics/make-dataset",
      request
    );
    return response.data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response) {
      throw new Error(
        `CHAP rejected the dataset (${err.response.status}): ${JSON.stringify(err.response.data)}`,
        { cause: err }
      );
    }
    throw err;
  }
}

/**
 * GET /v1/jobs/{job_id}/database_result
 * The id of the row a finished job created, e.g. the dataset a make-dataset job stored.
 */
export async function getJobDatabaseResult(jobId: string): Promise<number> {
  const response = await chapClient.get<{ id: number }>(`v1/jobs/${jobId}/database_result`);
  return response.data.id;
}

const BACKTESTS_ERROR_HINTS: Record<number, string> = {
  404: "The dataset or one of the models does not exist in CHAP.",
  422: "The target column is not in the dataset, or no org unit has target values to train on.",
};

/**
 * POST /v1/analytics/create-backtests
 * Evaluates several configured models on one stored dataset with the same settings, one CHAP
 * job per model; a model failing does not affect the others. Each job's database result is
 * the id of the backtest it stored.
 */
export async function createBacktests(
  request: MakeBacktestsRequest
): Promise<MakeBacktestsResponse> {
  try {
    const response = await chapClient.post<MakeBacktestsResponse>(
      "v1/analytics/create-backtests",
      request
    );
    return response.data;
  } catch (err) {
    if (axios.isAxiosError(err) && err.response) {
      const status = err.response.status;
      const hint = BACKTESTS_ERROR_HINTS[status] ?? "";
      throw new Error(
        `CHAP refused the evaluations (${status}): ${JSON.stringify(err.response.data)}${hint ? ` — ${hint}` : ""}`,
        { cause: err }
      );
    }
    throw err;
  }
}

export type ChapAlert = {
  id: number;
  orgUnit: string;
  timePeriod: string;
  level: string;
  approved: "pending" | "approved" | "declined";
};

/**
 * GET /v1/crud/alerts?predictionId=
 * The alerts a prediction raised, with the decision on each. CHAP raises them before it reports
 * the prediction job as done, so none means the forecast crossed no threshold.
 */
export async function getPredictionAlerts(predictionId: string): Promise<ChapAlert[]> {
  const response = await chapClient.get<ChapAlert[]>("v1/crud/alerts", {
    params: { predictionId },
  });
  return response.data;
}
