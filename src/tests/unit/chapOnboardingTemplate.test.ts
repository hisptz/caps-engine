import { describe, expect, it } from "vitest";
import { Handlers } from "@/services/worker/constants/handlers.ts";
import { validateHandlerConfig } from "@/shared/handlers/catalog.ts";
import {
  buildOnboardingPlan,
  checkOnboardingSetup,
  climatePipelineRuns,
  onboardingColumns,
  onboardingParamsSchema,
} from "@/shared/templates/chapOnboarding.ts";
import type { TemplatePredictionSetup } from "@/shared/templates/climatePrediction.ts";

const CASES = "fbfJHSPpUQD";
const POP = "WUg3MYWQ7pt";
const RAIN_DE = "Dxnn4m3pX1w";
const team = { users: ["xE7jOejl9FI"], userGroups: [] };

function params(overrides: Record<string, unknown> = {}) {
  return onboardingParamsSchema.parse({
    name: "Malaria Malawi",
    periodType: "MONTHLY",
    orgUnit: { level: 3, ids: [] },
    history: { start: "201801", end: "202412" },
    disease: {
      column: "disease_cases",
      dataItemId: CASES,
      label: "malaria cases",
      pull: { routeCode: "caps-src-hmis" },
    },
    climate: [
      {
        name: "rainfall",
        pipelineId: "rain-districts",
        tableId: "rain_districts",
        collection: "districts",
        reducer: "sum",
        dhis2: { dataElementId: RAIN_DE, pipelineId: "rain-dhis2" },
      },
      {
        name: "mean_temperature",
        label: "temperature",
        pipelineId: "temp-districts",
        tableId: "temp_districts",
        collection: "districts",
      },
    ],
    covariates: [{ name: "population", dataItemId: POP }],
    evaluation: { modelIds: [1, "ewars"] },
    notify: { modellers: team },
    ...overrides,
  });
}

const setup: TemplatePredictionSetup = {
  id: 12,
  name: "EWARS Malawi",
  backtestId: 40,
  periodType: "month",
  orgUnits: ["O6uvpzGd5pu"],
  covariateSources: [{ covariate: "rainfall", dataElementId: RAIN_DE }],
};

const routine = {
  prediction: { predictionSetupId: 12, periodsAhead: 3, recentPeriods: 2, cronExpr: "0 6 * * 1" },
};

function stepsOf(plan: ReturnType<typeof buildOnboardingPlan>, role: string) {
  return plan.pipelines.find((p) => p.role === role)!.steps;
}

describe("onboarding parameters", () => {
  it("refuses period ids of the wrong type", () => {
    const result = onboardingParamsSchema.safeParse({
      ...params(),
      history: { start: "2018W1", end: "202412" },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["history", "start"]);
  });

  it("refuses two columns with one name", () => {
    const result = onboardingParamsSchema.safeParse({
      ...params(),
      covariates: [{ name: "rainfall", dataItemId: POP }],
    });
    expect(result.error?.issues.map((i) => i.path)).toEqual([["covariates", 0, "name"]]);
  });

  it("refuses a weather provider that cannot forecast", () => {
    const result = onboardingParamsSchema.safeParse({
      ...params(),
      evaluation: { modelIds: [1], futureWeatherProvider: "observed" },
    });
    expect(result.error?.issues[0]?.path).toEqual(["evaluation", "futureWeatherProvider"]);
  });

  it("needs org units", () => {
    const result = onboardingParamsSchema.safeParse({ ...params(), orgUnit: { ids: [] } });
    expect(result.error?.issues[0]?.path).toEqual(["orgUnit"]);
  });
});

describe("onboarding plan", () => {
  it("computes climate, pulls disease, builds the dataset and evaluates once approved", () => {
    const plan = buildOnboardingPlan(params(), null, { instanceName: "HMIS" });

    expect(plan.pipelines.map((p) => p.role)).toEqual([
      "climate",
      "disease",
      "dataset",
      "evaluate",
    ]);
    expect(plan.joins).toEqual([
      expect.objectContaining({
        key: "data",
        kind: "merge",
        sources: ["climate", "disease"],
        target: "dataset",
      }),
      expect.objectContaining({
        key: "evaluate",
        kind: "connector",
        source: "dataset",
        target: "evaluate",
        requiresApproval: true,
      }),
    ]);
    expect(plan.join).toBe(plan.joins[0]);
    expect(plan.startOnCreate).toBe(true);
    expect(plan.workflow.cronExpr).toBeNull();
  });

  it("gives every step settings its handler accepts", () => {
    for (const plan of [
      buildOnboardingPlan(params(), null),
      buildOnboardingPlan(params(routine), setup),
    ]) {
      for (const pipeline of plan.pipelines) {
        for (const step of pipeline.steps) {
          expect(
            validateHandlerConfig(step.handlerKey, step.handlerConfig),
            step.name
          ).toMatchObject({
            success: true,
          });
        }
      }
    }
  });

  it("runs each Open Geo Service pipeline over the history, the DHIS2 delivery too", () => {
    const steps = stepsOf(buildOnboardingPlan(params(), null), "climate");

    expect(steps.map((s) => s.handlerConfig.pipelineId)).toEqual([
      "rain-districts",
      "rain-dhis2",
      "temp-districts",
    ]);
    expect(steps[0]!.handlerKey).toBe(Handlers.GEOSERVICE_PIPELINE_RUN);
    expect(steps[0]!.handlerConfig.period).toEqual({
      mode: "fixed",
      periodType: "monthly",
      id: "201801",
      endId: "202412",
    });
  });

  it("ingests datasets, saves them to tables and uploads the ones kept in DHIS2", () => {
    const dataset = {
      datasetId: "era5land_precipitation_daily",
      periodType: "daily",
      collection: "districts",
      dailyRollup: "sum",
    };
    const weekly = params({
      periodType: "WEEKLY",
      history: { start: "2024W1", end: "2024W52" },
      climate: [
        { name: "rainfall", dataset, dhis2: { dataElementId: RAIN_DE } },
        {
          name: "mean_temperature",
          dataset: { ...dataset, datasetId: "era5land_temperature_daily", dailyRollup: "mean" },
        },
      ],
    });
    const plan = buildOnboardingPlan(weekly, null);
    const steps = stepsOf(plan, "climate");
    const period = { mode: "fixed", periodType: "weekly", id: "2024W1", endId: "2024W52" };

    expect(steps.map((s) => s.handlerKey)).toEqual([
      Handlers.GEOSERVICE_INGEST,
      Handlers.GEOSERVICE_TABLE_SAVE,
      Handlers.DHIS2_DATA_UPLOAD,
    ]);
    expect(steps[0]!.handlerConfig).toEqual({
      datasetIds: ["era5land_precipitation_daily", "era5land_temperature_daily"],
      period,
    });
    expect(steps[1]!.handlerConfig).toMatchObject({
      period,
      orgUnit: { levels: [3] },
      tables: [
        {
          tableId: "caps_era5land_precipitation_daily_districts_mean",
          dhis2: { dataElementId: RAIN_DE, dailyRollup: "sum" },
        },
        { tableId: "caps_era5land_temperature_daily_districts_mean" },
      ],
    });
    for (const step of steps) {
      expect(validateHandlerConfig(step.handlerKey, step.handlerConfig)).toMatchObject({
        success: true,
      });
    }
    expect(onboardingColumns(weekly)[1]!.source).toEqual({
      kind: "geoservice",
      tableId: "caps_era5land_precipitation_daily_districts_mean",
      collection: "districts",
      dailyRollup: "sum",
      dataElementId: RAIN_DE,
    });
  });

  it("refuses monthly climate in a weekly dataset", () => {
    const result = onboardingParamsSchema.safeParse({
      ...params(),
      periodType: "WEEKLY",
      history: { start: "2024W1", end: "2024W52" },
      climate: [
        {
          name: "rainfall",
          dataset: { datasetId: "rain_monthly", periodType: "monthly", collection: "districts" },
        },
      ],
    });
    expect(result.error?.issues.map((i) => i.path)).toEqual([
      ["climate", 0, "dataset", "periodType"],
    ]);
  });

  it("runs a pipeline two columns share once", () => {
    const shared = params({
      climate: [
        {
          name: "rain_sum",
          pipelineId: "rain",
          tableId: "rain",
          collection: "districts",
          reducer: "sum",
        },
        {
          name: "rain_max",
          pipelineId: "rain",
          tableId: "rain",
          collection: "districts",
          reducer: "max",
        },
      ],
    });
    expect(climatePipelineRuns(shared).map((r) => r.pipelineId)).toEqual(["rain"]);
  });

  it("pulls the disease history and runs analytics after it", () => {
    const steps = stepsOf(buildOnboardingPlan(params(), null, { instanceName: "HMIS" }), "disease");

    expect(steps.map((s) => s.handlerKey)).toEqual([
      Handlers.DHIS2_INSTANCE_PULL,
      Handlers.DHIS2_DATA_UPLOAD,
      Handlers.DHIS2_ANALYTICS_RUN,
    ]);
    expect(steps[0]!.handlerConfig).toMatchObject({
      mapped: [CASES],
      period: { mode: "fixed", periodType: "MONTHLY", start: "201801", end: "202412" },
    });
  });

  it("builds the dataset from every column and asks for a review", () => {
    const steps = stepsOf(buildOnboardingPlan(params(), null), "dataset");

    expect(steps.map((s) => s.handlerKey)).toEqual([
      Handlers.CHAP_DATASET_CREATE,
      Handlers.PREDICTION_POLL,
      Handlers.DHIS2_NOTIFY,
    ]);
    expect(steps[0]!.handlerConfig.columns).toEqual([
      { name: "disease_cases", source: { kind: "dhis2", dataItemId: CASES } },
      {
        name: "rainfall",
        source: {
          kind: "geoservice",
          tableId: "rain_districts",
          collection: "districts",
          reducer: "sum",
          dataElementId: RAIN_DE,
        },
      },
      {
        name: "mean_temperature",
        source: { kind: "geoservice", tableId: "temp_districts", collection: "districts" },
      },
      { name: "population", source: { kind: "dhis2", dataItemId: POP } },
    ]);
    expect(steps[1]!.handlerConfig).toEqual({ readResult: true });
  });

  it("evaluates on the disease column and tells the modellers", () => {
    const steps = stepsOf(buildOnboardingPlan(params(), null), "evaluate");

    expect(steps.map((s) => s.handlerKey)).toEqual([
      Handlers.CHAP_EVALUATION_CREATE,
      Handlers.CHAP_EVALUATION_POLL,
      Handlers.DHIS2_NOTIFY,
    ]);
    expect(steps[0]!.handlerConfig).toMatchObject({
      targetColumn: "disease_cases",
      modelIds: [1, "ewars"],
    });
  });

  it("evaluates straight away when the review is off", () => {
    const plan = buildOnboardingPlan(params({ reviewData: false }), null);

    expect(plan.joins.at(-1)).toMatchObject({ requiresApproval: false });
    expect(stepsOf(plan, "dataset").map((s) => s.handlerKey)).not.toContain(Handlers.DHIS2_NOTIFY);
  });

  it("stops once the dataset is in CHAP when evaluations are off", () => {
    const plan = buildOnboardingPlan(params({ evaluation: null }), null);

    expect(plan.pipelines.map((p) => p.role)).toEqual(["climate", "disease", "dataset"]);
    expect(plan.joins.map((j) => j.key)).toEqual(["data"]);
    // Nobody is asked to review data nothing waits for
    expect(stepsOf(plan, "dataset").map((s) => s.handlerKey)).not.toContain(Handlers.DHIS2_NOTIFY);
  });

  it("starts at the dataset when there is nothing to fetch", () => {
    const plan = buildOnboardingPlan(params({ climate: [], disease: { dataItemId: CASES } }), null);

    expect(plan.pipelines.map((p) => p.role)).toEqual(["dataset", "evaluate"]);
    expect(plan.joins.map((j) => j.key)).toEqual(["evaluate"]);
  });
});

describe("routine plan", () => {
  it("keeps the data pipelines, refreshes recent periods and predicts on a schedule", () => {
    const plan = buildOnboardingPlan(params(routine), setup);

    expect(plan.pipelines.map((p) => p.role)).toEqual(["climate", "disease", "prediction"]);
    expect(plan.joins).toEqual([
      expect.objectContaining({ key: "data", kind: "merge", target: "prediction" }),
    ]);
    expect(plan.startOnCreate).toBe(false);
    expect(plan.workflow.cronExpr).toBe("0 6 * * 1");
    expect(stepsOf(plan, "climate")[0]!.handlerConfig.period).toEqual({
      mode: "rolling",
      periodType: "monthly",
      count: 2,
    });
    expect(stepsOf(plan, "disease")[0]!.handlerConfig.period).toEqual({
      mode: "relative",
      periodType: "MONTHLY",
      count: 2,
      offset: 1,
    });
  });

  it("predicts from the same columns the dataset was built from", () => {
    const p = params(routine);
    const [trigger] = stepsOf(buildOnboardingPlan(p, setup), "prediction");

    expect(trigger!.handlerConfig).toMatchObject({
      backtestId: 40,
      predictionSetupId: 12,
      columns: onboardingColumns(p),
    });
  });

  it("refuses a setup of another period type or with inputs the workflow lacks", () => {
    const errors = checkOnboardingSetup(params(routine), {
      ...setup,
      periodType: "week",
      covariateSources: [{ covariate: "humidity", dataElementId: RAIN_DE }],
    });

    expect(errors.map((e) => e.message)).toEqual([
      expect.stringContaining("is weekly"),
      expect.stringContaining('"humidity"'),
    ]);
  });
});
