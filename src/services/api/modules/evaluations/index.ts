import { Elysia } from "elysia";
import { z } from "zod";
import {
  getBacktestParameters,
  getChapModels,
  getDatasetRows,
  getEvaluations,
  getPredictionSetup,
} from "@/services/api/modules/evaluations/service.ts";

const predictionSetupIdParams = z.object({ id: z.coerce.number().int().positive() });
const datasetIdParams = z.object({ id: z.coerce.number().int().positive() });
const backtestParametersQuery = z.object({
  periodType: z.enum(["week", "month"]).default("month"),
});

export const evaluationsModule = new Elysia({ tags: ["Evaluations"] })
  .get("/evaluations", () => getEvaluations(), {
    detail: {
      summary: "List CHAP evaluations (backtests)",
      description:
        "Proxies GET /v1/crud/backtests from CHAP. Each evaluation carries `predictionSetupId`, which is null when no prediction setup has been created for it yet. Always returns HTTP 200; error/code fields present when CHAP is unreachable.",
      operationId: "listEvaluations",
      responses: {
        "200": {
          description:
            "List of evaluations (may be empty with error/code fields if CHAP is unavailable)",
        },
      },
    },
  })
  .get("/prediction-setups/:id", ({ params }) => getPredictionSetup(params.id), {
    params: predictionSetupIdParams,
    detail: {
      summary: "Get a CHAP prediction setup",
      description:
        "Proxies GET /v1/crud/prediction-setups/{id} from CHAP. Returns `setup: null` when the setup does not exist. Always returns HTTP 200; error/code fields present when CHAP is unreachable.",
      operationId: "getPredictionSetup",
      responses: {
        "200": { description: "Prediction setup detail, or null when it does not exist" },
      },
    },
  })
  .get("/chap/models", () => getChapModels(), {
    detail: {
      summary: "List CHAP's configured models",
      description:
        "Proxies GET /v1/crud/configured-models from CHAP, with each model's covariates, target and period type, for choosing dataset columns and models to evaluate. Always returns HTTP 200; error/code fields present when CHAP is unreachable.",
      operationId: "listChapModels",
    },
  })
  .get("/chap/backtest-parameters", ({ query }) => getBacktestParameters(query.periodType), {
    query: backtestParametersQuery,
    detail: {
      summary: "CHAP's default evaluation settings",
      description:
        "Proxies GET /v1/analytics/backtest-parameters from CHAP for weekly or monthly data. Always returns HTTP 200; error/code fields present when CHAP is unreachable.",
      operationId: "listBacktestParameters",
    },
  })
  .get("/chap/datasets/:id/rows", ({ params }) => getDatasetRows(params.id), {
    params: datasetIdParams,
    detail: {
      summary: "A CHAP dataset's stored values",
      description:
        "Proxies GET /v1/crud/datasets/{id}/df from CHAP: one row per org unit (`location`) and period (`time_period`), null for a missing value, so a review shows what the models will see. `rows` is null when the dataset does not exist. Always returns HTTP 200; error/code fields present when CHAP is unreachable.",
      operationId: "getChapDatasetRows",
    },
  });
