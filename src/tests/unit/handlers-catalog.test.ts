import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  formatHandlerConfigIssues,
  getHandlerDescriptor,
  isKnownHandlerKey,
  listHandlerDescriptors,
  validateHandlerConfig,
} from "@/shared/handlers/catalog.ts";
import { CAPS_FIELD_KEY } from "@/shared/handlers/fields.ts";
import { climateOpenEoConfigSchema } from "@/services/worker/services/handlers/climateOpenEo/schemas/config.ts";
import { predictionTriggerConfigSchema } from "@/services/worker/services/handlers/predictionTrigger/schemas/config.ts";
import { thresholdGenerationConfigSchema } from "@/services/worker/services/handlers/thresholdGeneration/schemas/config.ts";
import { alertGenerationConfigSchema } from "@/services/worker/services/handlers/alertGeneration/schemas/config.ts";
import { predictionDataDownloadConfigSchema } from "@/services/worker/services/handlers/predictionDataDownload/schemas/config.ts";
import { dhis2DataUploadConfigSchema } from "@/services/worker/services/handlers/dhis2DataUpload/schemas/config.ts";
import { dhis2AnalyticsRunConfigSchema } from "@/services/worker/services/handlers/dhis2AnalyticsRun/schemas/config.ts";

describe("handler catalog", () => {
  it("lists all registered handlers with display metadata", () => {
    const handlers = listHandlerDescriptors();
    expect(handlers).toHaveLength(23);
    const keys = handlers.map((h) => h.key).sort();
    expect(keys).toEqual(
      [
        "alert-generation",
        "alert-review-wait",
        "chap-dataset-create",
        "chap-evaluation-create",
        "chap-evaluation-poll",
        "open-climate-service-sync",
        "climate-openeo-create",
        "climate-openeo-download",
        "climate-openeo-poll",
        "ocs-pipeline-run",
        "geoservice-ingest",
        "geoservice-table-save",
        "dhis2-analytics-run",
        "dhis2-data-check",
        "dhis2-data-upload",
        "dhis2-instance-pull",
        "dhis2-instance-push",
        "dhis2-notify",
        "event-data-upload",
        "prediction-data-download",
        "prediction-poll",
        "prediction-trigger",
        "threshold-generation",
      ].sort()
    );
    const climateCreate = handlers.find((h) => h.key === "climate-openeo-create");
    expect(climateCreate?.displayName).toBe("Open Geo Service Create");
    expect(climateCreate?.queueName).toBe("step.climate-openeo-create");
    expect(climateCreate?.schemas?.config).toBeDefined();
    expect(climateCreate?.schemas?.context).toBeDefined();
    const climatePoll = handlers.find((h) => h.key === "climate-openeo-poll");
    expect(climatePoll?.displayName).toBe("Open Geo Service Poll");
    expect(climatePoll?.queueName).toBe("step.climate-openeo-poll");
    const climateDownload = handlers.find((h) => h.key === "climate-openeo-download");
    expect(climateDownload?.displayName).toBe("Open Geo Service Download");
    expect(climateDownload?.queueName).toBe("step.climate-openeo-download");
  });

  it("tells the app which DHIS2 picker to draw for hinted fields", () => {
    const hint = (handlerKey: string, ...path: string[]) => {
      let node = getHandlerDescriptor(handlerKey)?.schemas?.config;
      for (const key of path) {
        node = (node?.properties as Record<string, Record<string, unknown>> | undefined)?.[key];
      }
      return node?.[CAPS_FIELD_KEY];
    };

    expect(hint("dhis2-data-check", "dataElements")).toBe("dataElement");
    expect(hint("dhis2-data-check", "orgUnit")).toBe("orgUnits");
    expect(hint("dhis2-data-check", "period")).toBe("period");
    expect(hint("dhis2-instance-pull", "routeCode")).toBe("connectedInstance");
    expect(hint("dhis2-instance-push", "routeCode")).toBe("connectedInstance");
    expect(hint("dhis2-notify", "recipients", "userGroups")).toBe("userGroups");
    // A hint is only drawing advice: it changes nothing about what is valid
    expect(hint("dhis2-data-check", "chunkOrgUnits")).toBeUndefined();
  });

  it("registers dhis2-instance-pull with a period context override", () => {
    const d = getHandlerDescriptor("dhis2-instance-pull");
    expect(d?.displayName).toBe("DHIS2 Instance Pull");
    expect(d?.queueName).toBe("step.dhis2-instance-pull");
    expect(d?.tags).toEqual(["dhis2", "pull"]);
    expect(d?.schemas?.config).toBeDefined();
    expect(d?.schemas?.context).toBeDefined();
  });

  it("describes every handler's result for connector conditions", () => {
    for (const descriptor of listHandlerDescriptors()) {
      const { outputs } = descriptor;
      if ("passThrough" in outputs) {
        continue;
      }
      const keys = outputs.fields.map((field) => field.key);
      expect(new Set(keys).size, `${descriptor.key} has duplicate output keys`).toBe(keys.length);
      for (const field of outputs.fields) {
        expect(field.type, `${descriptor.key}.${field.key}`).toBe("number");
      }
    }
    expect(getHandlerDescriptor("dhis2-notify")?.outputs).toEqual({ passThrough: true });
    expect(getHandlerDescriptor("alert-generation")?.outputs).toEqual({
      fields: [{ key: "count", label: "Alerts raised", type: "number" }],
    });
  });

  it("isKnownHandlerKey accepts registry keys only", () => {
    expect(isKnownHandlerKey("climate-openeo-create")).toBe(true);
    expect(isKnownHandlerKey("climate-openeo-poll")).toBe(true);
    expect(isKnownHandlerKey("climate-openeo-download")).toBe(true);
    expect(isKnownHandlerKey("climate-data-trigger")).toBe(false);
  });

  it("getHandlerDescriptor returns a single entry", () => {
    const d = getHandlerDescriptor("prediction-data-download");
    expect(d?.displayName).toBe("Prediction Data Download");
    expect(d?.schemas?.config).toBeDefined();
  });

  it("validateHandlerConfig rejects missing config when schema exists", () => {
    const result = validateHandlerConfig("prediction-trigger", undefined);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(formatHandlerConfigIssues(result.issues).error).toBe("Invalid handler configuration");
    }
  });

  it("validateHandlerConfig accepts handlers without config schema", () => {
    expect(validateHandlerConfig("climate-openeo-poll", undefined).success).toBe(true);
    expect(validateHandlerConfig("climate-openeo-poll", {}).success).toBe(true);
  });

  it("validateHandlerConfig keeps existing prediction-poll steps valid and checks polling", () => {
    expect(validateHandlerConfig("prediction-poll", {}).success).toBe(true);
    expect(
      validateHandlerConfig("prediction-poll", {
        polling: { intervalSeconds: 60, timeoutHours: 12 },
      }).success
    ).toBe(true);
    expect(
      validateHandlerConfig("prediction-poll", { polling: { intervalSeconds: 1 } }).success
    ).toBe(false);
  });
});

describe("handler config JSON Schema round-trip", () => {
  const predictionTriggerValid = {
    backtestId: 2,
    predictionSetupId: 3,
    name: "run-1",
    period: { endPeriod: "202608", numberOfPeriodsToGenerate: 3 },
  };

  const thresholdValid = {
    orgUnit: { ids: ["OU1"] },
    period: { years: ["2023"], periodType: "Monthly", yearsToInclude: 2 },
    dataElementIds: ["DE1"],
    outputDataElementId: "DE_OUT",
  };

  const cases = [
    {
      name: "prediction-trigger",
      schema: predictionTriggerConfigSchema,
      valid: predictionTriggerValid,
    },
    {
      name: "prediction-data-download",
      schema: predictionDataDownloadConfigSchema,
      valid: { dataElementIds: { "0.5": "abcdefghijk" } },
    },
    {
      name: "threshold-generation",
      schema: thresholdGenerationConfigSchema,
      valid: thresholdValid,
    },
    {
      name: "alert-generation",
      schema: alertGenerationConfigSchema,
      valid: {
        orgUnit: { ids: ["OU1"] },
        period: { periods: ["202301"] },
        thresholdDataElementId: "DE_THRESHOLD",
        valueDataElementIds: ["DE_VALUE"],
      },
    },
    {
      name: "dhis2-data-upload",
      schema: dhis2DataUploadConfigSchema,
      valid: { importStrategy: "CREATE" },
    },
    {
      name: "dhis2-analytics-run",
      schema: dhis2AnalyticsRunConfigSchema,
      valid: {
        runOptions: { lastYears: 1 },
        polling: { pollIntervalMs: 5000, maxAttempts: 2 },
      },
    },
  ] as const;

  for (const { name, schema, valid } of cases) {
    it(`round-trips ${name} valid config`, () => {
      const json = z.toJSONSchema(schema, { target: "draft-2020-12" });
      const rebuilt = z.fromJSONSchema(json);
      expect(schema.safeParse(valid).success).toBe(true);
      expect(rebuilt.safeParse(valid).success).toBe(true);
    });
  }

  it("prediction-data-download allows an omitted mapping, which falls back to the setup's quantile targets", () => {
    expect(predictionDataDownloadConfigSchema.safeParse({}).success).toBe(true);
    expect(predictionDataDownloadConfigSchema.safeParse({ dataElementIds: {} }).success).toBe(true);
    expect(
      predictionDataDownloadConfigSchema.safeParse({ dataElementIds: { "0.5": "" } }).success
    ).toBe(false);
  });

  it("catalog schemas leave defaulted fields optional, for steps saved before they existed", () => {
    const json = getHandlerDescriptor("dhis2-instance-pull")!.schemas!.config!;
    const rebuilt = z.fromJSONSchema(json);
    const savedBeforeOrgUnitMatch = {
      routeCode: "caps-src-play",
      items: [{ from: "fbfJHSPpUQD", fromType: "DATA_ELEMENT" }],
      orgUnit: { levels: [2] },
      period: { mode: "relative", periodType: "MONTHLY", count: 3, offset: 1 },
    };
    expect(rebuilt.safeParse(savedBeforeOrgUnitMatch).success).toBe(true);
    expect(rebuilt.safeParse({ ...savedBeforeOrgUnitMatch, orgUnitMatch: "name" }).success).toBe(
      false
    );
  });

  it("climate-openeo-create round-trips valid structural config", () => {
    const valid = {
      datasetId: "x",
      exportId: "x-daily",
      aggregation: { method: "mean" as const },
      period: { periodType: "daily" as const, id: "20240101" },
      orgUnit: { ids: ["ou1"] },
    };
    const json = z.toJSONSchema(climateOpenEoConfigSchema, { target: "draft-2020-12" });
    const rebuilt = z.fromJSONSchema(json);
    expect(climateOpenEoConfigSchema.safeParse(valid).success).toBe(true);
    expect(rebuilt.safeParse(valid).success).toBe(true);
  });
});
