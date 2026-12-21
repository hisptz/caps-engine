import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildMockContext,
  buildMockStepExecution,
  buildMockTaskHandle,
} from "@/tests/utils/helpers.ts";

vi.mock("@/services/worker/utils/chap.ts", () => ({
  createBacktests: vi.fn(),
  getJobStatus: vi.fn(),
  getJobDescription: vi.fn(),
  getJobDatabaseResult: vi.fn(),
  getJobLogTail: vi.fn(),
}));

import {
  createBacktests,
  getJobDatabaseResult,
  getJobDescription,
  getJobStatus,
} from "@/services/worker/utils/chap.ts";
import {
  chapEvaluationCreate,
  datasetIdFrom,
} from "@/services/worker/services/handlers/chapEvaluationCreate/index.ts";
import { chapEvaluationCreateConfigSchema } from "@/services/worker/services/handlers/chapEvaluationCreate/schemas/config.ts";
import { chapEvaluationPoll } from "@/services/worker/services/handlers/chapEvaluationPoll/index.ts";
import { StepPermanentError, StepWaitingError } from "@/services/worker/types/service.ts";

const tasks = () => ({ startTask: vi.fn().mockResolvedValue(buildMockTaskHandle()) });
const config = { name: "Malaria", modelIds: [3, "naive"] };

describe("chap-evaluation-create", () => {
  beforeEach(() => vi.clearAllMocks());

  it("fills CHAP's defaults and refuses settings CHAP would", () => {
    expect(chapEvaluationCreateConfigSchema.parse(config)).toMatchObject({
      targetColumn: "disease_cases",
      nPeriods: 3,
      nSplits: 7,
      nRetrain: 1,
      futureWeatherProvider: "climatology",
    });
    expect(chapEvaluationCreateConfigSchema.safeParse({ ...config, modelIds: [] }).success).toBe(
      false
    );
    expect(
      chapEvaluationCreateConfigSchema.safeParse({ ...config, nSplits: 2, nRetrain: 3 }).success
    ).toBe(false);
    expect(
      chapEvaluationCreateConfigSchema.safeParse({ ...config, futureWeatherProvider: "observed" })
        .success
    ).toBe(false);
  });

  it("takes the dataset from the config first, else from the step before", () => {
    expect(datasetIdFrom(7, { datasetId: 42 })).toBe(7);
    expect(datasetIdFrom(undefined, { datasetId: 42 })).toBe(42);
    expect(datasetIdFrom(undefined, { datasetId: "42" })).toBeUndefined();
    expect(datasetIdFrom(undefined, null)).toBeUndefined();
  });

  it("starts one job per model on the dataset the step before read", async () => {
    vi.mocked(createBacktests).mockResolvedValue({
      specificationId: 5,
      jobs: [
        { configuredModelId: 3, jobId: "j1" },
        { configuredModelId: 4, jobId: "j2" },
      ],
    });
    const ctx = buildMockContext({
      handlerConfig: config,
      input: { datasetId: 42 },
      tasks: tasks(),
    });

    await expect(chapEvaluationCreate.execute(ctx)).resolves.toEqual({
      datasetId: 42,
      specificationId: 5,
      jobs: [
        { configuredModelId: 3, jobId: "j1" },
        { configuredModelId: 4, jobId: "j2" },
      ],
      modelCount: 2,
    });
    expect(vi.mocked(createBacktests).mock.calls[0]![0]).toMatchObject({
      name: "Malaria",
      datasetId: 42,
      modelIds: [3, "naive"],
      futureWeatherProvider: "climatology",
    });
  });

  it("fails permanently without a dataset", async () => {
    const ctx = buildMockContext({ handlerConfig: config, input: {}, tasks: tasks() });
    await expect(chapEvaluationCreate.execute(ctx)).rejects.toBeInstanceOf(StepPermanentError);
    expect(createBacktests).not.toHaveBeenCalled();
  });
});

describe("chap-evaluation-poll", () => {
  const input = {
    datasetId: 42,
    specificationId: 5,
    jobs: [
      { configuredModelId: 3, jobId: "j1" },
      { configuredModelId: 4, jobId: "j2" },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getJobDescription).mockResolvedValue(null);
  });

  function ctx(overrides: Parameters<typeof buildMockContext>[0] = {}) {
    return buildMockContext({
      input,
      stepExecution: buildMockStepExecution({ startedAt: new Date() }),
      tasks: tasks(),
      ...overrides,
    });
  }

  it("keeps waiting while a job runs, remembering finished ones", async () => {
    vi.mocked(getJobStatus).mockImplementation(async (id) => (id === "j1" ? "SUCCESS" : "STARTED"));

    const error = (await chapEvaluationPoll
      .execute(ctx())
      .catch((e: unknown) => e)) as StepWaitingError;

    expect(error).toBeInstanceOf(StepWaitingError);
    expect(error.retryAfterMs).toBe(60_000);
    expect(error.state).toEqual({ statuses: { j1: "SUCCESS", j2: "STARTED" }, checks: 1 });
  });

  it("does not ask again about a job already finished", async () => {
    vi.mocked(getJobStatus).mockResolvedValue("STARTED");
    await chapEvaluationPoll
      .execute(ctx({ waitState: { statuses: { j1: "SUCCESS" }, checks: 1 } }))
      .catch(() => null);
    expect(getJobStatus).toHaveBeenCalledTimes(1);
    expect(getJobStatus).toHaveBeenCalledWith("j2");
  });

  it("succeeds when some models were evaluated, listing the failures", async () => {
    vi.mocked(getJobStatus).mockImplementation(async (id) => (id === "j1" ? "SUCCESS" : "FAILURE"));
    vi.mocked(getJobDatabaseResult).mockResolvedValue(901);
    vi.mocked(getJobDescription).mockResolvedValue({ result: "model crashed" } as never);

    await expect(chapEvaluationPoll.execute(ctx())).resolves.toEqual({
      datasetId: 42,
      specificationId: 5,
      backtests: [{ configuredModelId: 3, jobId: "j1", backtestId: 901 }],
      failed: [{ configuredModelId: 4, jobId: "j2", status: "FAILURE", detail: "model crashed" }],
      succeededCount: 1,
      failedCount: 1,
    });
  });

  it("fails permanently when every model failed", async () => {
    vi.mocked(getJobStatus).mockResolvedValue("FAILURE");
    await expect(chapEvaluationPoll.execute(ctx())).rejects.toThrow(
      /All 2 CHAP evaluations failed/
    );
  });

  it("gives up after the timeout", async () => {
    vi.mocked(getJobStatus).mockResolvedValue("STARTED");
    const longAgo = new Date(Date.now() - 25 * 3_600_000);
    await expect(
      chapEvaluationPoll.execute(
        ctx({ stepExecution: buildMockStepExecution({ startedAt: longAgo }) })
      )
    ).rejects.toBeInstanceOf(StepPermanentError);
  });

  it("needs the jobs from chap-evaluation-create", async () => {
    await expect(chapEvaluationPoll.execute(ctx({ input: {} }))).rejects.toBeInstanceOf(
      StepPermanentError
    );
  });
});
