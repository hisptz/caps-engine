import { z } from "zod";
import { Handlers } from "@/services/worker/constants/handlers.ts";
import {
  PERIOD_ID_PATTERNS,
  pullPeriodTypeSchema,
} from "@/services/worker/services/handlers/dhis2InstancePull/schemas/config.ts";
import { MAX_ROLLING_COUNT } from "@/services/worker/services/handlers/climateOpenEo/schemas/config.ts";
import { NON_FORECASTING_WEATHER_PROVIDERS } from "@/services/worker/services/handlers/chapEvaluationCreate/schemas/config.ts";
import { dailyRollupSchema, type DatasetColumn } from "@/services/worker/utils/datasetColumns.ts";
import { spatialMethodSchema } from "@/services/worker/services/handlers/geoserviceTableSave/schemas/config.ts";
import { GEOSERVICE_PIPELINE_ID_PATTERN } from "@/shared/clients/geoservicePipelines.ts";
import { SOURCE_ROUTE_CODE_PATTERN } from "@/shared/constants/sourceRoutes.ts";
import {
  dhis2RecipientsSchema,
  hasRecipients,
  type Dhis2Recipients,
} from "@/shared/pipeline/notifications.ts";
import { cronExprSchema } from "@/shared/utils/cron.ts";
import {
  listWords,
  plural,
  type PlannedJoin,
  type PlannedPipeline,
  type PlannedStep,
  type TemplateIssue,
  type TemplatePlan,
} from "@/shared/templates/plan.ts";
import {
  setupPeriodType,
  type TemplatePredictionSetup,
} from "@/shared/templates/climatePrediction.ts";

// ============================================================
// Template: CHAP onboarding
// For a place with no CHAP prediction setup yet. Onboarding: ingest the climate history into
// Open Geo Service and aggregate it to tables, pull the disease history, build a CHAP dataset from both, let
// someone review it, evaluate models on it and tell the modeller, who picks the best one in
// CHAP's modeling app and creates a prediction setup from it. Choosing that setup turns the
// workflow into routine predictions: the same climate and disease pipelines refresh the
// recent periods on a schedule, and the setup predicts from the same columns.
// ============================================================

export const CHAP_ONBOARDING_TEMPLATE = "chap-onboarding";

const uid = z.string().regex(/^[A-Za-z][A-Za-z0-9]{10}$/, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

/** Column names as CHAP's models read them, e.g. rainfall, mean_temperature */
const columnName = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]*$/, { message: "Use lower-case letters, digits and _" })
  .max(60);

const pipelineId = z.string().regex(GEOSERVICE_PIPELINE_ID_PATTERN, {
  message: "Pick an Open Geo Service pipeline",
});

const noOne = { users: [], userGroups: [] };

const climateColumnBase = {
  name: columnName,
  /** What it is called in names, e.g. "rainfall"; the column name otherwise */
  label: z.string().trim().min(1).max(60).optional(),
};

/** A column from an Open Geo Service dataset: CAPS ingests it and saves it to a table itself. */
export const onboardingDatasetColumnSchema = z.object({
  ...climateColumnBase,
  dataset: z.object({
    /** An Open Geo Service data source, ingested on the first run when it is not yet */
    datasetId: z.string().min(1),
    /** Its own periods. Daily values are rolled up; others must match the workflow's. */
    periodType: z.enum(["daily", "weekly", "monthly"]),
    /** Areas the values are reported on: features whose ids are the org units' ids */
    collection: z.string().min(1),
    method: spatialMethodSchema.default("mean"),
    dailyRollup: dailyRollupSchema.default("mean"),
  }),
  /** Also kept in DHIS2, in this data element */
  dhis2: z.object({ dataElementId: uid }).optional(),
});

/** A column an Open Geo Service pipeline someone set up already computes into its table. */
export const onboardingPipelineColumnSchema = z.object({
  ...climateColumnBase,
  /** Open Geo Service pipeline that computes the column into its table */
  pipelineId,
  /** Table dataset the pipeline writes, and the feature collection its rows are on */
  tableId: z.string().min(1),
  collection: z.string().min(1),
  reducer: z.string().min(1).optional(),
  /** Also kept in DHIS2: the data element, and the pipeline that delivers it there */
  dhis2: z.object({ dataElementId: uid, pipelineId }).optional(),
});

export const onboardingClimateColumnSchema = z.union([
  onboardingDatasetColumnSchema,
  onboardingPipelineColumnSchema,
]);

export const onboardingParamsSchema = z
  .object({
    name: z.string().min(1).max(200),
    description: z.string().max(1000).optional(),
    periodType: pullPeriodTypeSchema,
    orgUnit: z.object({
      level: z.number().int().positive().optional(),
      ids: z.array(uid).default([]),
    }),
    /** The periods the dataset covers, as DHIS2 period ids */
    history: z.object({ start: z.string().min(1), end: z.string().min(1) }),
    /** What the models predict; read from analytics in staging */
    disease: z.object({
      column: columnName.default("disease_cases"),
      dataItemId: uid,
      label: z.string().trim().min(1).max(60).optional(),
      /** Pull it from a connected instance first; without it, it is already in staging */
      pull: z
        .object({
          routeCode: z.string().regex(SOURCE_ROUTE_CODE_PATTERN, {
            message: "Pick a connected instance (route code starting with caps-src-)",
          }),
          orgUnitMatch: z.enum(["id", "code"]).default("id"),
        })
        .optional(),
    }),
    climate: z.array(onboardingClimateColumnSchema).default([]),
    /** More columns already in staging, e.g. population */
    covariates: z.array(z.object({ name: columnName, dataItemId: uid })).default([]),
    /** Wait for someone to approve the dataset before the evaluations run */
    reviewData: z.boolean().default(true),
    /** Null: onboarding ends once the dataset is in CHAP, and the modeller evaluates there */
    evaluation: z
      .object({
        modelIds: z.array(z.union([z.number().int().positive(), z.string().min(1)])).min(1),
        nPeriods: z.number().int().min(1).default(3),
        nSplits: z.number().int().min(1).default(7),
        stride: z.number().int().min(1).default(1),
        futureWeatherProvider: z.string().min(1).default("climatology"),
      })
      .nullable(),
    /** Chosen once a prediction setup exists: the workflow then predicts on a schedule */
    prediction: z
      .object({
        predictionSetupId: z.number().int().positive(),
        periodsAhead: z.number().int().min(1).max(52).default(3),
        /** How many recent periods each scheduled run refreshes */
        recentPeriods: z.number().int().min(1).max(MAX_ROLLING_COUNT.weekly).default(3),
        cronExpr: cronExprSchema.nullable().default(null),
      })
      .nullable()
      .default(null),
    notify: z
      .object({
        /** Told when the data is ready for review, the evaluations are done, or a prediction ran */
        modellers: dhis2RecipientsSchema.default(noOne),
        /** Told when any of the workflow's pipelines fails */
        onFailure: dhis2RecipientsSchema.default(noOne),
      })
      .default({ modellers: noOne, onFailure: noOne }),
  })
  .superRefine((params, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    const pattern = PERIOD_ID_PATTERNS[params.periodType];
    for (const key of ["start", "end"] as const) {
      if (!pattern.test(params.history[key])) {
        issue(["history", key], `Use a ${params.periodType.toLowerCase()} period ID`);
      }
    }
    if (!params.orgUnit.level && params.orgUnit.ids.length === 0) {
      issue(["orgUnit"], "Choose the org units the dataset covers");
    }
    const named: [string, (string | number)[]][] = [
      [params.disease.column, ["disease", "column"]],
      ...params.climate.map((c, i): [string, (string | number)[]] => [
        c.name,
        ["climate", i, "name"],
      ]),
      ...params.covariates.map((c, i): [string, (string | number)[]] => [
        c.name,
        ["covariates", i, "name"],
      ]),
    ];
    const seen = new Set<string>();
    for (const [name, path] of named) {
      if (seen.has(name)) issue(path, `Two columns are called "${name}"`);
      seen.add(name);
    }
    const dataElements = new Set<string>();
    params.climate.forEach((column, i) => {
      if (column.dhis2) {
        if (dataElements.has(column.dhis2.dataElementId)) {
          issue(["climate", i, "dhis2", "dataElementId"], "Two columns use this data element");
        }
        dataElements.add(column.dhis2.dataElementId);
      }
      if (!("dataset" in column)) return;
      const { periodType } = column.dataset;
      if (periodType !== "daily" && periodType !== params.periodType.toLowerCase()) {
        issue(
          ["climate", i, "dataset", "periodType"],
          `${periodType} values cannot fill a ${params.periodType.toLowerCase()} dataset`
        );
      }
    });
    const weather = params.evaluation?.futureWeatherProvider;
    if (weather && NON_FORECASTING_WEATHER_PROVIDERS.has(weather)) {
      issue(
        ["evaluation", "futureWeatherProvider"],
        "This weather provider reads the forecast window's own data; use climatology or another forecasting provider"
      );
    }
    const recent = params.prediction?.recentPeriods;
    if (params.periodType === "MONTHLY" && recent && recent > MAX_ROLLING_COUNT.monthly) {
      issue(
        ["prediction", "recentPeriods"],
        `Refresh at most ${MAX_ROLLING_COUNT.monthly} months per run`
      );
    }
  });

export type OnboardingParams = z.infer<typeof onboardingParamsSchema>;
export type OnboardingClimateColumn = z.infer<typeof onboardingClimateColumnSchema>;
export type OnboardingDatasetColumn = z.infer<typeof onboardingDatasetColumnSchema>;
export type OnboardingPipelineColumn = z.infer<typeof onboardingPipelineColumnSchema>;

export const isDatasetColumn = (c: OnboardingClimateColumn): c is OnboardingDatasetColumn =>
  "dataset" in c;
export const isPipelineColumn = (c: OnboardingClimateColumn): c is OnboardingPipelineColumn =>
  !isDatasetColumn(c);

/**
 * The table CAPS saves a dataset to. It depends only on what the values are, so workflows
 * that use the same dataset, areas and method share one table and its history.
 */
export function climateTableId({
  datasetId,
  collection,
  method,
}: OnboardingDatasetColumn["dataset"]) {
  return `caps_${datasetId}_${collection}_${method}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .slice(0, 128);
}

/** Onboarding builds the dataset and evaluates; routine predicts from the chosen setup. */
export type OnboardingPhase = "onboarding" | "routine";

export function onboardingPhase(params: OnboardingParams): OnboardingPhase {
  return params.prediction ? "routine" : "onboarding";
}

/** The dataset's columns and where each is read from: the same for building and predicting. */
export function onboardingColumns(params: OnboardingParams): DatasetColumn[] {
  return [
    {
      name: params.disease.column,
      source: { kind: "dhis2", dataItemId: params.disease.dataItemId },
    },
    ...params.climate.map((column): DatasetColumn => ({
      name: column.name,
      source: {
        kind: "geoservice",
        ...(isDatasetColumn(column)
          ? {
              tableId: climateTableId(column.dataset),
              collection: column.dataset.collection,
              ...(column.dataset.periodType === "daily"
                ? { dailyRollup: column.dataset.dailyRollup }
                : {}),
            }
          : {
              tableId: column.tableId,
              collection: column.collection,
              ...(column.reducer ? { reducer: column.reducer } : {}),
            }),
        ...(column.dhis2 ? { dataElementId: column.dhis2.dataElementId } : {}),
      },
    })),
    ...params.covariates.map((c): DatasetColumn => ({
      name: c.name,
      source: { kind: "dhis2", dataItemId: c.dataItemId },
    })),
  ];
}

/** Every Open Geo Service pipeline the climate pipeline runs, with the column it serves. */
export function climatePipelineRuns(
  params: OnboardingParams
): { pipelineId: string; column: OnboardingPipelineColumn; into: "table" | "dhis2" }[] {
  const runs = params.climate
    .filter(isPipelineColumn)
    .flatMap((column) => [
      { pipelineId: column.pipelineId, column, into: "table" as const },
      ...(column.dhis2
        ? [{ pipelineId: column.dhis2.pipelineId, column, into: "dhis2" as const }]
        : []),
    ]);
  // Two columns may share a pipeline; it runs once
  return runs.filter(
    (run, index) => runs.findIndex((r) => r.pipelineId === run.pipelineId) === index
  );
}

/**
 * Checks against the prediction setup the routine phase runs. The setup was made in CHAP
 * from one of this workflow's evaluations, so its period type and inputs should match.
 */
export function checkOnboardingSetup(
  params: OnboardingParams,
  setup: TemplatePredictionSetup
): TemplateIssue[] {
  const errors: TemplateIssue[] = [];
  const path = "prediction.predictionSetupId";
  const periodType = setupPeriodType(setup);
  if (periodType !== params.periodType) {
    errors.push({
      path,
      message: `Prediction setup "${setup.name}" is ${periodType?.toLowerCase() ?? setup.periodType}; this workflow's dataset is ${params.periodType.toLowerCase()}`,
    });
  }
  if (setup.orgUnits.length === 0) {
    errors.push({ path, message: `Prediction setup "${setup.name}" has no org units` });
  }
  const columns = new Set(onboardingColumns(params).map((c) => c.name));
  const missing = setup.covariateSources.map((s) => s.covariate).filter((c) => !columns.has(c));
  if (missing.length > 0) {
    errors.push({
      path,
      message: `Prediction setup "${setup.name}" reads ${listWords(missing.map((c) => `"${c}"`))}, which this workflow does not supply`,
    });
  }
  return errors;
}

// ------------------------------------------------------------
// Plan
// ------------------------------------------------------------

const DEFAULT_IMPORT = { importStrategy: "CREATE_AND_UPDATE" };

const ANALYTICS_STEP: PlannedStep = {
  name: "Run analytics",
  description:
    "Rebuilds the analytics tables in staging so the new values can be read into the dataset.",
  handlerKey: Handlers.DHIS2_ANALYTICS_RUN,
  handlerConfig: {},
};

const climateLabel = (column: OnboardingClimateColumn) =>
  column.label ?? column.name.replaceAll("_", " ");
/** Names looked up outside the plan. */
export type OnboardingNames = {
  /** The connected instance's name, e.g. "HMIS" */
  instanceName?: string | null;
  /** Staging data element names by id */
  dataElementNames?: Record<string, string>;
};

/** The disease data by its label, else its data element's name, else its column */
const diseaseLabel = (params: OnboardingParams, names: OnboardingNames) =>
  params.disease.label ??
  names.dataElementNames?.[params.disease.dataItemId] ??
  params.disease.column.replaceAll("_", " ");

function unitOf(params: OnboardingParams) {
  return params.periodType === "WEEKLY" ? "week" : "month";
}

function historyPhrase(params: OnboardingParams) {
  return `${params.history.start} to ${params.history.end}`;
}

function recentPhrase(params: OnboardingParams, recent: number) {
  const unit = unitOf(params);
  return recent === 1 ? `the last complete ${unit}` : `the last ${recent} complete ${unit}s`;
}

function orgUnitConfig(params: OnboardingParams) {
  return {
    ...(params.orgUnit.ids.length > 0 ? { ids: params.orgUnit.ids } : {}),
    ...(params.orgUnit.level ? { levels: [params.orgUnit.level] } : {}),
  };
}

function notifyStep(
  name: string,
  description: string,
  recipients: Dhis2Recipients,
  subject: string,
  message: string
): PlannedStep {
  return {
    name,
    description,
    handlerKey: Handlers.DHIS2_NOTIFY,
    handlerConfig: { recipients, subject, message },
  };
}

/** Onboarding covers the history once; routine refreshes the recent periods each run. */
type Window = { kind: "history" } | { kind: "recent"; count: number };

/**
 * Ingests the datasets the climate columns read, saves them per area to tables, and uploads
 * the columns also kept in DHIS2. Columns that read one table share it.
 */
function datasetColumnSteps(
  params: OnboardingParams,
  period: Record<string, unknown>,
  span: string
): PlannedStep[] {
  const columns = params.climate.filter(isDatasetColumn);
  if (columns.length === 0) return [];
  const datasetIds = [...new Set(columns.map((c) => c.dataset.datasetId))];
  const tables = new Map<string, Record<string, unknown>>();
  for (const { dataset, dhis2 } of columns) {
    const tableId = climateTableId(dataset);
    tables.set(tableId, {
      tableId,
      datasetId: dataset.datasetId,
      collection: dataset.collection,
      method: dataset.method,
      ...tables.get(tableId),
      ...(dhis2
        ? { dhis2: { dataElementId: dhis2.dataElementId, dailyRollup: dataset.dailyRollup } }
        : {}),
    });
  }
  const labels = listWords(columns.map(climateLabel));
  const areas = listWords([...new Set(columns.map((c) => c.dataset.collection))]);
  const stored = columns.filter((c) => c.dhis2);
  const steps: PlannedStep[] = [
    {
      name: "Get the climate data",
      description: `Checks that Open Geo Service holds ${listWords(datasetIds)} for ${span} and downloads what is missing. The first run can take hours.`,
      handlerKey: Handlers.GEOSERVICE_INGEST,
      handlerConfig: { datasetIds, period },
    },
    {
      name: `Aggregate ${labels} to ${areas}`,
      description: `Computes ${labels} for ${areas} and saves the values in Open Geo Service, where CHAP's dataset is built from.`,
      handlerKey: Handlers.GEOSERVICE_TABLE_SAVE,
      handlerConfig: {
        tables: [...tables.values()],
        period,
        ...(stored.length > 0 ? { orgUnit: orgUnitConfig(params) } : {}),
      },
    },
  ];
  if (stored.length > 0) {
    steps.push({
      name: `Upload ${listWords(stored.map(climateLabel))}`,
      description: "Also stores these values in staging (create and update).",
      handlerKey: Handlers.DHIS2_DATA_UPLOAD,
      handlerConfig: DEFAULT_IMPORT,
    });
  }
  return steps;
}

function climatePipeline(
  params: OnboardingParams,
  window: Window,
  suffix: string
): PlannedPipeline {
  const periodType = params.periodType.toLowerCase();
  const period =
    window.kind === "history"
      ? { mode: "fixed", periodType, id: params.history.start, endId: params.history.end }
      : { mode: "rolling", periodType, count: window.count };
  const labels = params.climate.map(climateLabel);
  const span =
    window.kind === "history" ? historyPhrase(params) : recentPhrase(params, window.count);
  const stored = params.climate.some((c) => c.dhis2);
  return {
    role: "climate",
    name: `Compute climate in Open Geo Service${suffix}`,
    description:
      `Computes ${listWords(labels)} for ${span} in Open Geo Service` +
      (stored ? ", and delivers the columns kept in DHIS2 to staging." : "."),
    onFailure: params.notify.onFailure,
    steps: [
      ...climatePipelineRuns(params).map(({ pipelineId, column, into }) => ({
        name:
          into === "table"
            ? `Compute ${climateLabel(column)}`
            : `Deliver ${climateLabel(column)} to DHIS2`,
        description:
          into === "table"
            ? `Runs Open Geo Service pipeline "${pipelineId}", which writes ${climateLabel(column)} per org unit into table ${column.tableId}.`
            : `Runs Open Geo Service pipeline "${pipelineId}", which delivers ${climateLabel(column)} to data element ${column.dhis2!.dataElementId} in staging.`,
        handlerKey: Handlers.GEOSERVICE_PIPELINE_RUN,
        handlerConfig: { pipelineId, period, mode: "live" },
      })),
      ...datasetColumnSteps(params, period, span),
    ],
  };
}

function diseasePipeline(
  params: OnboardingParams,
  window: Window,
  names: OnboardingNames,
  suffix: string
): PlannedPipeline | null {
  const pull = params.disease.pull;
  if (!pull) return null;
  const instance = names.instanceName?.trim() || "the source instance";
  const label = diseaseLabel(params, names);
  const period =
    window.kind === "history"
      ? { mode: "fixed", periodType: params.periodType, ...params.history }
      : { mode: "relative", periodType: params.periodType, count: window.count, offset: 1 };
  const span =
    window.kind === "history" ? historyPhrase(params) : recentPhrase(params, window.count);
  return {
    role: "disease",
    name: `Pull ${label} from ${instance}${suffix}`,
    description: `Pulls ${label} for ${span} from ${instance}, uploads it to staging and runs analytics.`,
    onFailure: params.notify.onFailure,
    steps: [
      {
        name: `Pull ${label} from ${instance}`,
        description: `Reads ${label} from ${instance} through its connected-instance route.`,
        handlerKey: Handlers.DHIS2_INSTANCE_PULL,
        handlerConfig: {
          routeCode: pull.routeCode,
          mapped: [params.disease.dataItemId],
          orgUnit: orgUnitConfig(params),
          orgUnitMatch: pull.orgUnitMatch,
          period,
        },
      },
      {
        name: `Upload ${label}`,
        description: "Uploads the pulled values to staging (create and update).",
        handlerKey: Handlers.DHIS2_DATA_UPLOAD,
        handlerConfig: DEFAULT_IMPORT,
      },
      ANALYTICS_STEP,
    ],
  };
}

function datasetPipeline(params: OnboardingParams, suffix: string): PlannedPipeline {
  const columns = onboardingColumns(params);
  const steps: PlannedStep[] = [
    {
      name: "Build the CHAP dataset",
      description: `Reads ${plural(columns.length, "column")} for ${historyPhrase(params)} (climate from Open Geo Service, the rest from staging analytics) and sends them to CHAP as a dataset.`,
      handlerKey: Handlers.CHAP_DATASET_CREATE,
      handlerConfig: {
        name: params.name,
        period: { mode: "fixed", periodType: params.periodType, ...params.history },
        orgUnit: orgUnitConfig(params),
        columns,
      },
    },
    {
      name: "Wait for CHAP to save the dataset",
      description: "Checks the CHAP job until the dataset is saved, and reads its id.",
      handlerKey: Handlers.PREDICTION_POLL,
      handlerConfig: { readResult: true },
    },
  ];
  if (params.evaluation && params.reviewData && hasRecipients(params.notify.modellers)) {
    steps.push(
      notifyStep(
        "Ask for a data review",
        "Tells the modellers the dataset is in CHAP and waits for one of them to approve it in CAPS.",
        params.notify.modellers,
        `CAPS: ${params.name} data is ready for review`,
        "The dataset for {{pipelineName}} was saved in CHAP on {{date}} (dataset {{input.datasetId}}). " +
          "Review the data and approve it in CAPS to start the evaluations: {{runUrl}}"
      )
    );
  }
  return {
    role: "dataset",
    name: `Build the CHAP dataset${suffix}`,
    description: `Builds a ${params.periodType.toLowerCase()} CHAP dataset of ${listWords(columns.map((c) => c.name))} for ${historyPhrase(params)}.`,
    onFailure: params.notify.onFailure,
    steps,
  };
}

function evaluatePipeline(
  params: OnboardingParams,
  evaluation: NonNullable<OnboardingParams["evaluation"]>,
  suffix: string
): PlannedPipeline {
  const models = evaluation.modelIds.length;
  const steps: PlannedStep[] = [
    {
      name: `Evaluate ${plural(models, "model")}`,
      description: "Starts a backtest in CHAP for each model on the dataset built before.",
      handlerKey: Handlers.CHAP_EVALUATION_CREATE,
      handlerConfig: {
        name: params.name,
        modelIds: evaluation.modelIds,
        targetColumn: params.disease.column,
        nPeriods: evaluation.nPeriods,
        nSplits: evaluation.nSplits,
        stride: evaluation.stride,
        futureWeatherProvider: evaluation.futureWeatherProvider,
      },
    },
    {
      name: "Wait for the evaluations",
      description: "Checks the backtests until every one has finished.",
      handlerKey: Handlers.CHAP_EVALUATION_POLL,
      handlerConfig: {},
    },
  ];
  if (hasRecipients(params.notify.modellers)) {
    steps.push(
      notifyStep(
        "Tell the modellers the evaluations are ready",
        "Asks the modellers to compare the evaluations in CHAP's modeling app and create a prediction setup from the best.",
        params.notify.modellers,
        `CAPS: ${params.name} evaluations are ready`,
        "{{input.succeededCount}} evaluation(s) finished on {{date}} ({{input.failedCount}} failed). " +
          "Compare them in the Modeling App, create a prediction setup from the best one, " +
          "then choose it in CAPS to start routine predictions. Run details: {{runUrl}}"
      )
    );
  }
  return {
    role: "evaluate",
    name: `Evaluate models${suffix}`,
    description: `Evaluates ${plural(models, "model")} on the dataset in CHAP${hasRecipients(params.notify.modellers) ? " and tells the modellers" : ""}.`,
    onFailure: params.notify.onFailure,
    steps,
  };
}

function predictionPipeline(
  params: OnboardingParams,
  setup: TemplatePredictionSetup,
  suffix: string
): PlannedPipeline {
  const prediction = params.prediction!;
  const ahead = plural(prediction.periodsAhead, unitOf(params));
  const steps: PlannedStep[] = [
    {
      name: `Start the "${setup.name}" prediction in CHAP`,
      description: `Reads the dataset's columns from the setup's start period on and asks CHAP for ${ahead} ahead.`,
      handlerKey: Handlers.PREDICTION_TRIGGER,
      handlerConfig: {
        backtestId: setup.backtestId,
        predictionSetupId: setup.id,
        name: `${params.name} prediction`,
        period: { periodOffset: 1, numberOfPeriodsToGenerate: prediction.periodsAhead },
        columns: onboardingColumns(params),
      },
    },
    {
      name: "Wait for CHAP to finish",
      description: "Checks the CHAP job until it succeeds or fails.",
      handlerKey: Handlers.PREDICTION_POLL,
      handlerConfig: {},
    },
  ];
  if (hasRecipients(params.notify.modellers)) {
    steps.push(
      notifyStep(
        "Tell the modellers the prediction is ready",
        "Messages the modellers with a link to review it in the Modeling App.",
        params.notify.modellers,
        `CAPS: a new ${params.name} prediction is ready`,
        `A new prediction from "${setup.name}" ran on {{date}}. Review it in the Modeling App. Run details: {{runUrl}}`
      )
    );
  }
  return {
    role: "prediction",
    name: `Run the "${setup.name}" prediction${suffix}`,
    description: `Runs the "${setup.name}" prediction setup in CHAP for the next ${ahead}.`,
    onFailure: params.notify.onFailure,
    steps,
  };
}

/** How the data pipelines lead to the pipeline that reads them. */
function dataJoin(data: PlannedPipeline[], target: string, next: string): PlannedJoin | null {
  if (data.length === 2) {
    return {
      key: "data",
      kind: "merge",
      name: `Wait for climate and disease data, then ${next}`,
      sources: data.map((p) => p.role),
      target,
    };
  }
  if (data.length === 1) {
    return {
      key: "data",
      kind: "connector",
      name: `After the ${data[0]!.role} data, ${next}`,
      source: data[0]!.role,
      target,
    };
  }
  return null;
}

/**
 * The workflow, pipelines and joins the parameters stand for. Pure: no lookups. With a
 * prediction setup the plan is the routine one, which keeps the climate and disease roles so
 * those pipelines, and their history, carry over from onboarding.
 */
export function buildOnboardingPlan(
  params: OnboardingParams,
  setup: TemplatePredictionSetup | null,
  names: OnboardingNames = {}
): TemplatePlan {
  const suffix = ` · ${params.name}`;
  const routine = params.prediction && setup ? params.prediction : null;
  const window: Window = routine
    ? { kind: "recent", count: routine.recentPeriods }
    : { kind: "history" };

  const data = [
    params.climate.length > 0 ? climatePipeline(params, window, suffix) : null,
    diseasePipeline(params, window, names, suffix),
  ].filter((p): p is PlannedPipeline => p !== null);

  const joins: PlannedJoin[] = [];
  let pipelines: PlannedPipeline[];
  if (routine && setup) {
    const prediction = predictionPipeline(params, setup, suffix);
    pipelines = [...data, prediction];
    const join = dataJoin(data, prediction.role, "predict");
    if (join) joins.push(join);
  } else {
    const dataset = datasetPipeline(params, suffix);
    pipelines = [...data, dataset];
    const join = dataJoin(data, dataset.role, "build the dataset");
    if (join) joins.push(join);
    if (params.evaluation) {
      const evaluate = evaluatePipeline(params, params.evaluation, suffix);
      pipelines.push(evaluate);
      joins.push({
        key: "evaluate",
        kind: "connector",
        name: params.reviewData ? "Once the data is approved, evaluate" : "Then evaluate",
        source: dataset.role,
        target: evaluate.role,
        requiresApproval: params.reviewData,
      });
    }
  }

  return {
    workflow: {
      name: params.name,
      description: params.description ?? null,
      // Onboarding runs once; only routine predictions follow a schedule
      cronExpr: routine?.cronExpr ?? null,
    },
    pipelines,
    joins,
    join: joins[0] ?? null,
    startOnCreate: !routine,
  };
}
