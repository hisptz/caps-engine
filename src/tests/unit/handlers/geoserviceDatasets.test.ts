import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import path from "node:path";
import { AxiosError, AxiosHeaders } from "axios";
import { buildMockContext } from "@/tests/utils/helpers.ts";
import {
  StepPermanentError,
  StepWaitingError,
  type StepHandler,
} from "@/services/worker/types/service.ts";

vi.mock("@/shared/clients/climateApi.ts", () => ({
  climateApiClient: { get: vi.fn(), post: vi.fn() },
}));

import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { env } from "@/shared/utils";
import {
  geoserviceIngest,
  type GeoserviceIngestOutput,
} from "@/services/worker/services/handlers/geoserviceIngest/index.ts";
import {
  geoserviceTableSave,
  type GeoserviceTableSaveOutput,
} from "@/services/worker/services/handlers/geoserviceTableSave/index.ts";
import { sourcePeriod } from "@/shared/clients/geoserviceDatasets.ts";

const get = vi.mocked(climateApiClient.get);
const post = vi.mocked(climateApiClient.post);

const DAILY = "rain_daily";
const MONTHLY = "rain_monthly";
const polling = { pollIntervalMs: 1_000, maxAttempts: 3 };
const january = { mode: "fixed", periodType: "monthly", id: "202401", endId: "202401" };

type Fixture = {
  coverage?: Record<string, [string, string]>;
  jobs?: Record<string, { status: string; message?: string }[]>;
  rows?: Record<string, unknown>[];
};
let fixture: Fixture;

const accepted = (jobId: string) => ({
  status: 202,
  headers: { location: `/ingestions/jobs/${jobId}` },
  data: {},
});

function refusal(status: number, detail: string) {
  return new AxiosError("refused", undefined, undefined, undefined, {
    status,
    statusText: "",
    data: { detail },
    headers: {},
    config: { headers: new AxiosHeaders() },
  });
}

/** Runs a step the way the worker does: one more check of the attempt per StepWaitingError. */
async function run(handler: StepHandler, handlerConfig: Record<string, unknown>) {
  const ctx = buildMockContext({ handlerConfig });
  ctx.stepExecution.startedAt = new Date();
  for (;;) {
    try {
      return { ctx, result: await handler.execute(ctx) };
    } catch (err) {
      if (!(err instanceof StepWaitingError)) throw err;
      vi.advanceTimersByTime(err.retryAfterMs);
      ctx.waitState = JSON.parse(JSON.stringify(err.state)) as Record<string, unknown>;
    }
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2024-06-15T00:00:00Z") });
  fixture = {};
  get.mockImplementation(async (url: string) => {
    if (url === "/data-sources") {
      return {
        data: [
          { id: DAILY, period_type: "daily" },
          { id: MONTHLY, period_type: "monthly" },
        ],
      };
    }
    if (url === "/datasets") {
      return {
        data: {
          items: Object.entries(fixture.coverage ?? {}).map(([id, [start, end]]) => ({
            dataset_id: id,
            period_type: id === DAILY ? "daily" : "monthly",
            extent: { temporal: { start, end } },
          })),
        },
      };
    }
    if (url.startsWith("tables/")) return { data: { items: fixture.rows ?? [] } };
    const jobId = url.split("/").at(-1)!;
    const queue = fixture.jobs![jobId]!;
    const { status, message } = queue.length > 1 ? queue.shift()! : queue[0]!;
    return {
      data: { jobID: jobId, status, error: message ? { type: "Error", message } : null },
    };
  });
});

afterEach(() => vi.useRealTimers());

describe("sourcePeriod", () => {
  it("names periods as the sources do", () => {
    expect(sourcePeriod("2024-12-30", "daily")).toBe("2024-12-30");
    expect(sourcePeriod("2024-12-30", "weekly")).toBe("2025-W01");
    expect(sourcePeriod("2024-12-30", "monthly")).toBe("2024-12");
    expect(sourcePeriod("2024-12-30", "dekadal")).toBeNull();
  });
});

describe("geoservice-ingest", () => {
  it("downloads a dataset nobody has ingested yet, in its own periods", async () => {
    post.mockImplementation(async () => {
      fixture.coverage = { [DAILY]: ["2024-01-01", "2024-01-31"] };
      return accepted("j1");
    });
    fixture.jobs = { j1: [{ status: "running" }, { status: "successful" }] };

    const { result } = await run(geoserviceIngest, {
      datasetIds: [DAILY],
      period: january,
      polling,
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      "/ingestions",
      { dataset_id: DAILY, start: "2024-01-01", end: "2024-01-31", publish: true },
      { headers: { Prefer: "respond-async" } }
    );
    expect(result as GeoserviceIngestOutput).toEqual({
      ingested: 1,
      datasets: [
        {
          datasetId: DAILY,
          ingested: true,
          coverage: { start: "2024-01-01", end: "2024-01-31" },
        },
      ],
    });
  });

  it("leaves a dataset that covers the period alone", async () => {
    fixture.coverage = { [MONTHLY]: ["2023-01", "2024-01"] };
    const { result } = await run(geoserviceIngest, {
      datasetIds: [MONTHLY],
      period: january,
      polling,
    });
    expect(post).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ingested: 0 });
  });

  it("asks for the whole period when an ingested dataset starts later", async () => {
    fixture.coverage = { [MONTHLY]: ["2024-03", "2024-05"] };
    fixture.jobs = { j1: [{ status: "successful" }] };
    post.mockResolvedValue(accepted("j1"));
    await run(geoserviceIngest, { datasetIds: [MONTHLY], period: january, polling });
    expect(post.mock.calls[0]![1]).toMatchObject({ start: "2024-01", end: "2024-01" });
  });

  it("warns when the source has not published the end of the period", async () => {
    fixture.coverage = { [DAILY]: ["2024-01-01", "2024-01-20"] };
    fixture.jobs = { j1: [{ status: "successful" }] };
    post.mockResolvedValue(accepted("j1"));
    const { ctx } = await run(geoserviceIngest, {
      datasetIds: [DAILY],
      period: january,
      polling,
    });
    expect(ctx.log).toHaveBeenCalledWith(
      "WARN",
      expect.any(String),
      expect.objectContaining({ coveredUntil: "2024-01-20" })
    );
  });

  it("fails with the job's reason", async () => {
    fixture.jobs = { j1: [{ status: "failed", message: "source starts in 1950" }] };
    post.mockResolvedValue(accepted("j1"));
    await expect(
      run(geoserviceIngest, { datasetIds: [DAILY], period: january, polling })
    ).rejects.toThrow("source starts in 1950");
  });

  it("gives up on a job that outlasts the limit", async () => {
    fixture.jobs = { j1: [{ status: "running" }] };
    post.mockResolvedValue(accepted("j1"));
    await expect(
      run(geoserviceIngest, { datasetIds: [DAILY], period: january, polling })
    ).rejects.toThrow("did not finish");
  });

  it("refuses an unknown data source for good", async () => {
    await expect(
      run(geoserviceIngest, { datasetIds: ["nope"], period: january, polling })
    ).rejects.toBeInstanceOf(StepPermanentError);
  });
});

describe("geoservice-table-save", () => {
  const table = { tableId: "caps_rain", datasetId: DAILY, collection: "districts" };

  it("saves the part of the period the dataset has", async () => {
    fixture.coverage = { [DAILY]: ["2023-01-01", "2024-01-20"] };
    fixture.jobs = { j1: [{ status: "successful" }] };
    post.mockResolvedValue(accepted("j1"));

    const { result } = await run(geoserviceTableSave, {
      tables: [table],
      period: january,
      polling,
    });

    expect(post).toHaveBeenCalledWith(
      "/tables",
      {
        dataset_id: "caps_rain",
        workflow: {
          id: "aggregate_by_features",
          arguments: {
            dataset_id: DAILY,
            geometries: { from_features: "districts" },
            method: "mean",
          },
        },
        start: "2024-01-01",
        end: "2024-01-20",
      },
      { headers: { Prefer: "respond-async" } }
    );
    expect(result).toEqual({ tables: 1, tableIds: ["caps_rain"] });
  });

  it("writes the rolled-up values of a table kept in DHIS2 to a file", async () => {
    fixture.coverage = { [DAILY]: ["2024-01-01", "2024-01-31"] };
    fixture.jobs = { j1: [{ status: "successful" }] };
    fixture.rows = Array.from({ length: 31 }, (_, i) => ({
      feature_id: "ouA",
      period: `2024-01-${String(i + 1).padStart(2, "0")}`,
      value: 2,
    }));
    post.mockResolvedValue(accepted("j1"));

    const { result } = await run(geoserviceTableSave, {
      tables: [{ ...table, dhis2: { dataElementId: "RainDataEl1", dailyRollup: "sum" } }],
      period: january,
      polling,
    });
    const { filename, count } = result as GeoserviceTableSaveOutput;
    const file = path.resolve(env.OUTPUTS_DIR, filename!);
    try {
      expect(count).toBe(1);
      expect(await Bun.file(file).json()).toEqual({
        dataValues: [{ dataElement: "RainDataEl1", period: "202401", orgUnit: "ouA", value: "62" }],
      });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("says when the Open Geo Service is too old to save tables", async () => {
    fixture.coverage = { [DAILY]: ["2024-01-01", "2024-01-31"] };
    post.mockRejectedValue(refusal(405, "Method Not Allowed"));
    const attempt = run(geoserviceTableSave, { tables: [table], period: january, polling });
    await expect(attempt).rejects.toBeInstanceOf(StepPermanentError);
    await expect(attempt).rejects.toThrow("Update it to a version");
  });

  it("passes on why Open Geo Service refused", async () => {
    fixture.coverage = { [DAILY]: ["2024-01-01", "2024-01-31"] };
    post.mockRejectedValue(refusal(409, "table is written by pipeline x"));
    await expect(
      run(geoserviceTableSave, { tables: [table], period: january, polling })
    ).rejects.toThrow("table is written by pipeline x");
  });

  it("fails when the dataset has nothing for the period yet", async () => {
    fixture.coverage = { [DAILY]: ["2023-01-01", "2023-12-20"] };
    await expect(
      run(geoserviceTableSave, { tables: [table], period: january, polling })
    ).rejects.toThrow("it ends at 2023-12-20");
    expect(post).not.toHaveBeenCalled();
  });
});
