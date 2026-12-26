import { AxiosError } from "axios";
import { chapClient } from "@/shared/clients/chap.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import { logger } from "@/shared/utils";
import type { components } from "~types/chap";

type BacktestRead = components["schemas"]["BacktestRead"];
type PredictionSetupRead = components["schemas"]["PredictionSetupRead"];

export type Evaluation = {
  id: number;
  name: string;
  modelId: string;
  modelDisplayName: string;
  datasetName: string;
  periodType: string | null;
  created: string | null;
  predictionSetupId: number | null;
};

export type EvaluationsResponse = {
  evaluations: Evaluation[];
  error?: string;
  code?: string;
};

export type PredictionSetupResponse = {
  setup: PredictionSetupRead | null;
  error?: string;
  code?: string;
};

function mapEvaluation(backtest: BacktestRead): Evaluation {
  return {
    id: backtest.id,
    name: backtest.name ?? `Evaluation #${backtest.id}`,
    modelId: backtest.modelId,
    modelDisplayName: backtest.configuredModel?.name || backtest.modelId,
    datasetName: backtest.dataset?.name ?? "",
    periodType: backtest.dataset?.periodType ?? null,
    created: backtest.created ?? null,
    predictionSetupId: backtest.predictionSetupId ?? null,
  };
}

function chapErrorFields(error: unknown) {
  const message = error instanceof AxiosError ? error.message : "CHAP is currently unreachable";
  return { error: message, code: ApiErrorCode.CHAP_UNAVAILABLE };
}

export async function getEvaluations(): Promise<EvaluationsResponse> {
  try {
    const response = await chapClient.get<BacktestRead[]>("/v1/crud/backtests");
    if (!Array.isArray(response.data)) {
      logger.warn(
        `CHAP /v1/crud/backtests returned ${typeof response.data}, expected an array: ${JSON.stringify(response.data).slice(0, 200)}`
      );
      return {
        evaluations: [],
        error: "CHAP returned an unexpected response for backtests",
        code: ApiErrorCode.CHAP_UNAVAILABLE,
      };
    }
    return { evaluations: response.data.map(mapEvaluation) };
  } catch (error) {
    return { evaluations: [], ...chapErrorFields(error) };
  }
}

export async function getPredictionSetup(id: number): Promise<PredictionSetupResponse> {
  try {
    const response = await chapClient.get<PredictionSetupRead>(`/v1/crud/prediction-setups/${id}`);
    return { setup: response.data };
  } catch (error) {
    if (error instanceof AxiosError && error.response?.status === 404) {
      return { setup: null };
    }
    return { setup: null, ...chapErrorFields(error) };
  }
}

// ------------------------------------------------------------
// What the forecasting setup and the data review read from CHAP
// ------------------------------------------------------------

type ModelSpecRead = components["schemas"]["ModelSpecRead"];

/** A configured CHAP model, as far as choosing columns and models needs it. */
export type ChapModel = {
  id: number;
  name: string;
  displayName: string;
  description: string | null;
  /** "week", "month" or "any" */
  supportedPeriodType: string | null;
  covariates: string[];
  additionalContinuousCovariates: string[];
  target: string;
  archived: boolean;
};

export type ChapModelsResponse = { models: ChapModel[]; error?: string; code?: string };

export async function getChapModels(): Promise<ChapModelsResponse> {
  try {
    const { data } = await chapClient.get<ModelSpecRead[]>("/v1/crud/configured-models");
    return {
      models: (Array.isArray(data) ? data : []).map((model) => ({
        id: model.id,
        name: model.name,
        displayName: model.displayName || model.name,
        description: model.description ?? null,
        supportedPeriodType: model.supportedPeriodType ?? null,
        covariates: model.covariates.map((c) => c.name),
        additionalContinuousCovariates: model.additionalContinuousCovariates ?? [],
        target: model.target.name,
        archived: model.archived ?? false,
      })),
    };
  } catch (error) {
    return { models: [], ...chapErrorFields(error) };
  }
}

/** A backtest setting with CHAP's default, e.g. nSplits = 7. */
export type BacktestParameter = {
  name: string;
  label: string;
  description: string;
  default: number | string;
  type: string;
  minimum?: number | null;
};

export type BacktestParametersResponse = {
  parameters: BacktestParameter[];
  error?: string;
  code?: string;
};

export async function getBacktestParameters(
  periodType: "week" | "month"
): Promise<BacktestParametersResponse> {
  try {
    const { data } = await chapClient.get<BacktestParameter[]>(
      "/v1/analytics/backtest-parameters",
      { params: { periodType } }
    );
    return { parameters: Array.isArray(data) ? data : [] };
  } catch (error) {
    return { parameters: [], ...chapErrorFields(error) };
  }
}

/** One row per org unit and period, as CHAP stored the dataset; null for a missing value. */
export type DatasetRow = { time_period: string; location: string } & Record<
  string,
  string | number | null
>;

export type DatasetRowsResponse = {
  /** Null when CHAP has no such dataset */
  rows: DatasetRow[] | null;
  /** The value columns, without time_period and location */
  columns: string[];
  error?: string;
  code?: string;
};

const ROW_KEYS = new Set(["time_period", "location", "parent"]);

export async function getDatasetRows(datasetId: number): Promise<DatasetRowsResponse> {
  try {
    const { data } = await chapClient.get<DatasetRow[]>(`/v1/crud/datasets/${datasetId}/df`);
    const rows = Array.isArray(data) ? data : [];
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
      (key) => !ROW_KEYS.has(key)
    );
    return { rows, columns };
  } catch (error) {
    if (error instanceof AxiosError && error.response?.status === 404) {
      return { rows: null, columns: [] };
    }
    return { rows: null, columns: [], ...chapErrorFields(error) };
  }
}
