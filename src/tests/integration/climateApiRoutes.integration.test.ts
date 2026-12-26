import { describe, it, expect, vi, beforeEach, type MockInstance } from "vitest";
import axios, { type AxiosError } from "axios";

vi.mock("@/shared/clients/climateApi.ts", () => ({
  climateApiClient: {
    get: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("@/services/api/utils/climate/jobRegistry.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/services/api/utils/climate/jobRegistry.ts")>();
  return {
    ...actual,
    climateJobRegistry: {
      record: vi.fn(),
      updateStatus: vi.fn(),
      listActive: vi.fn(),
    },
  };
});

import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { climateJobRegistry } from "@/services/api/utils/climate/jobRegistry.ts";
import { ClimateService } from "@/services/api/modules/climate/service.ts";
import { ApiError } from "@/shared/api/errors.ts";
import { logger } from "@/shared/utils";

const climateService = new ClimateService();

const mockGet = vi.mocked(climateApiClient.get);
const mockPost = vi.mocked(climateApiClient.post);
const mockDelete = vi.mocked(climateApiClient.delete);
const mockRecord = vi.mocked(climateJobRegistry.record);
const mockUpdateStatus = vi.mocked(climateJobRegistry.updateStatus);
const mockListActive = vi.mocked(climateJobRegistry.listActive);

function makeAxiosError(status?: number): AxiosError {
  const err = new axios.AxiosError("Request failed");
  if (status !== undefined) {
    err.response = {
      status,
      data: {},
      headers: {},
      config: {} as never,
      statusText: String(status),
    };
  }
  return err;
}

async function expectApiError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error("expected promise to reject with an ApiError");
}

/** Serves the given documents by path, and 404 for any other. */
function serveStac(documents: Record<string, unknown>) {
  mockGet.mockImplementation((url: string) => {
    const document = documents[url];
    if (document instanceof Error) return Promise.reject(document);
    return document === undefined
      ? Promise.reject(makeAxiosError(404))
      : Promise.resolve({ data: document });
  });
}

const child = (href: string) => ({ rel: "child", href });
const RAIN = "chirps3_precipitation_daily";
const TEMPERATURE = "era5_land_temperature";
const HOST = "https://public.example/geo";

const STAC_LAYOUTS: Array<[string, Record<string, unknown>]> = [
  [
    "/stac/collections/{id}",
    {
      "/stac/catalog.json": {
        links: [
          { rel: "self", href: `${HOST}/stac/catalog.json` },
          child(`${HOST}/stac/collections/${RAIN}`),
          child(`${HOST}/stac/collections/${TEMPERATURE}/`),
        ],
      },
      [`/stac/collections/${RAIN}`]: { id: RAIN },
      [`/stac/collections/${TEMPERATURE}`]: { id: TEMPERATURE },
    },
  ],
  [
    "/stac/{id}/collection.json",
    {
      "/stac/catalog.json": {
        links: [
          child(`${HOST}/stac/${RAIN}/collection.json`),
          child(`${HOST}/stac/${TEMPERATURE}/collection.json`),
        ],
      },
      [`/stac/${RAIN}/collection.json`]: { id: RAIN },
      [`/stac/${TEMPERATURE}/collection.json`]: { id: TEMPERATURE },
    },
  ],
  [
    "/stac/{kind}/{id}/collection.json",
    {
      "/stac/catalog.json": {
        links: [
          { rel: "root", href: "./catalog.json" },
          child("./rasters/catalog.json"),
          child("./tables/catalog.json"),
        ],
      },
      "/stac/rasters/catalog.json": {
        links: [{ rel: "parent", href: "../catalog.json" }, child(`./${RAIN}/collection.json`)],
      },
      // A restricted dataset is linked by geoservice's public address
      "/stac/tables/catalog.json": {
        links: [child(`${HOST}/stac/tables/${TEMPERATURE}/collection.json`)],
      },
      [`/stac/rasters/${RAIN}/collection.json`]: { id: `rasters/${RAIN}` },
      [`/stac/tables/${TEMPERATURE}/collection.json`]: { id: `tables/${TEMPERATURE}` },
    },
  ],
];
const NESTED = STAC_LAYOUTS[2]![1];

describe.each(STAC_LAYOUTS)("STAC collections served at %s", (_layout, documents) => {
  beforeEach(() => {
    mockGet.mockReset();
    serveStac(documents);
  });

  it("lists every collection under its dataset id", async () => {
    expect(await climateService.listCollections()).toEqual({
      collections: [{ id: RAIN }, { id: TEMPERATURE }],
    });
  });

  it("gets one collection by dataset id", async () => {
    expect(await climateService.getCollection(RAIN)).toEqual({ id: RAIN });
  });

  it("throws a 404 ApiError when the collection is not published", async () => {
    const err = await expectApiError(climateService.getCollection("missing"));

    expect(err.status).toBe(404);
    expect(err.code).toBe("collection_not_found");
    expect(err.details).toEqual({ collectionId: "missing" });
  });
});

describe("STAC catalog failures", () => {
  let warn: MockInstance<typeof logger.warn>;

  beforeEach(() => {
    mockGet.mockReset();
    warn = vi.spyOn(logger, "warn").mockReturnValue(logger);
  });

  it("skips a collection that fails to load and logs a warning", async () => {
    serveStac({ ...NESTED, [`/stac/rasters/${RAIN}/collection.json`]: makeAxiosError(503) });

    expect(await climateService.listCollections()).toEqual({ collections: [{ id: TEMPERATURE }] });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(RAIN));
  });

  it("skips a sub-catalog that fails to load and logs a warning", async () => {
    serveStac({ ...NESTED, "/stac/tables/catalog.json": makeAxiosError(503) });

    expect(await climateService.listCollections()).toEqual({ collections: [{ id: RAIN }] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("/stac/tables/catalog.json"));
  });

  it("ignores links outside the catalog and links back to it", async () => {
    serveStac({
      "/stac/catalog.json": { links: [child("./catalog.json"), child("https://other.example/x")] },
    });

    expect(await climateService.listCollections()).toEqual({ collections: [] });
    expect(mockGet).toHaveBeenCalledOnce();
  });

  it("returns no collections for an empty catalogue", async () => {
    serveStac({ "/stac/catalog.json": { type: "Catalog", links: [] } });

    expect(await climateService.listCollections()).toEqual({ collections: [] });
  });

  it("throws a 502 ApiError when the catalogue is unavailable", async () => {
    serveStac({ "/stac/catalog.json": makeAxiosError(502) });

    for (const request of [climateService.listCollections(), climateService.getCollection("x")]) {
      const err = await expectApiError(request);
      expect(err.status).toBe(502);
      expect(err.code).toBe("climate_api_unavailable");
    }
  });

  it("throws a 502 ApiError when the collection itself is unavailable", async () => {
    serveStac({ ...NESTED, [`/stac/rasters/${RAIN}/collection.json`]: makeAxiosError(502) });

    const err = await expectApiError(climateService.getCollection(RAIN));

    expect(err.status).toBe(502);
  });
});

describe("ClimateService.listDataSources", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns data sources on success", async () => {
    const templates = [{ dataset_id: "chirps3_precipitation_daily" }];
    mockGet.mockResolvedValueOnce({ data: templates });

    const result = await climateService.listDataSources();

    expect(result).toEqual(templates);
    expect(mockGet).toHaveBeenCalledWith("/data-sources");
  });
});

describe("ClimateService.getDataSource", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns data source detail on success", async () => {
    const template = { dataset_id: "chirps3_precipitation_daily" };
    mockGet.mockResolvedValueOnce({ data: template });

    const result = await climateService.getDataSource("chirps3_precipitation_daily");

    expect(result).toEqual(template);
    expect(mockGet).toHaveBeenCalledWith("/data-sources/chirps3_precipitation_daily");
  });
});

describe("ClimateService.listIngestions", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns ingestion list on success", async () => {
    const payload = { kind: "IngestionList", items: [] };
    mockGet.mockResolvedValueOnce({ data: payload });

    const result = await climateService.listIngestions();

    expect(result).toEqual(payload);
    expect(mockGet).toHaveBeenCalledWith("/ingestions");
  });
});

describe("ClimateService.createIngestion", () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockRecord.mockReset();
  });

  it("forwards Prefer header and normalizes async 202 response by default", async () => {
    mockPost.mockResolvedValueOnce({
      status: 202,
      data: { ingestion_id: "ing-1", status: "accepted" },
      headers: { location: "/ingestions/jobs/job-abc" },
      config: {} as never,
      statusText: "Accepted",
    });

    const body = {
      dataset_id: "chirps3_precipitation_daily",
      start: "2024-01-01",
      overwrite: false,
      publish: true,
    };
    const response = await climateService.createIngestion({ async: true }, body);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      jobId: "job-abc",
      status: "accepted",
      ingestion_id: "ing-1",
    });
    expect(mockPost).toHaveBeenCalledWith("/ingestions", body, {
      headers: { Prefer: "respond-async" },
    });
    expect(mockRecord).toHaveBeenCalledWith("job-abc", "ingestion", "chirps3_precipitation_daily");
  });

  it("omits Prefer header when async=false", async () => {
    const upstream = { ingestion_id: "ing-1", status: "completed" };
    mockPost.mockResolvedValueOnce({
      status: 200,
      data: upstream,
      headers: {},
      config: {} as never,
      statusText: "OK",
    });

    const body = {
      dataset_id: "chirps3_precipitation_daily",
      start: "2024-01-01",
      overwrite: false,
      publish: true,
    };
    const response = await climateService.createIngestion({ async: false }, body);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(upstream);
    expect(mockPost).toHaveBeenCalledWith("/ingestions", body, { headers: {} });
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("forwards an ingestion body without start for forecast templates", async () => {
    mockPost.mockResolvedValueOnce({
      status: 202,
      data: { ingestion_id: "ing-forecast", status: "accepted" },
      headers: { location: "/ingestions/jobs/job-forecast" },
      config: {} as never,
      statusText: "Accepted",
    });

    const body = {
      dataset_id: "forecast_template",
      overwrite: false,
      publish: true,
    };
    const response = await climateService.createIngestion({ async: true }, body);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      jobId: "job-forecast",
      status: "accepted",
      ingestion_id: "ing-forecast",
    });
    expect(mockPost).toHaveBeenCalledWith("/ingestions", body, {
      headers: { Prefer: "respond-async" },
    });
  });
});

describe("ClimateService.getIngestion", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns ingestion record on success", async () => {
    const record = { ingestion_id: "ing-1", status: "completed" };
    mockGet.mockResolvedValueOnce({ data: record });

    const result = await climateService.getIngestion("ing-1");

    expect(result).toEqual(record);
    expect(mockGet).toHaveBeenCalledWith("/ingestions/ing-1");
  });
});

describe("ClimateService.getIngestionJob", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns job record on success", async () => {
    const job = { jobID: "job-abc", status: "running" };
    mockGet.mockResolvedValueOnce({ data: job });

    const result = await climateService.getIngestionJob("job-abc");

    expect(result).toEqual(job);
    expect(mockGet).toHaveBeenCalledWith("/ingestions/jobs/job-abc");
  });
});

describe("ClimateService.cancelIngestionJob", () => {
  beforeEach(() => {
    mockDelete.mockReset();
    mockUpdateStatus.mockReset();
  });

  it("returns upstream status and body on success", async () => {
    const jobRecord = { jobID: "job-abc", status: "cancelled" };
    mockDelete.mockResolvedValueOnce({
      status: 202,
      data: jobRecord,
      headers: {},
      config: {} as never,
      statusText: "Accepted",
    });

    const response = await climateService.cancelIngestionJob("job-abc");

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(jobRecord);
    expect(mockDelete).toHaveBeenCalledWith("/ingestions/jobs/job-abc");
    expect(mockUpdateStatus).toHaveBeenCalledWith("job-abc", "cancelled");
  });
});

describe("ClimateService.listActiveJobs", () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockListActive.mockReset();
    mockUpdateStatus.mockReset();
  });

  const createdAt = new Date("2026-10-13T08:00:00Z");
  const tracked = (jobId: string, status = "running") => ({
    jobId,
    kind: "ingestion",
    datasetId: `ds-${jobId}`,
    status,
    createdAt,
  });

  it("refreshes each tracked job and returns only those still active", async () => {
    mockListActive.mockResolvedValueOnce([tracked("job-1"), tracked("job-2", "accepted")]);
    mockGet.mockImplementation(async (url: string) => ({
      data: { status: url.endsWith("job-1") ? "running" : "successful" },
    }));

    const result = await climateService.listActiveJobs();

    expect(result.jobs).toEqual([tracked("job-1")]);
    expect(mockUpdateStatus).toHaveBeenCalledWith("job-1", "running");
    expect(mockUpdateStatus).toHaveBeenCalledWith("job-2", "successful");
  });

  it("drops jobs the climate-api no longer knows", async () => {
    mockListActive.mockResolvedValueOnce([tracked("job-gone")]);
    mockGet.mockRejectedValueOnce(makeAxiosError(404));

    const result = await climateService.listActiveJobs();

    expect(result.jobs).toEqual([]);
    expect(mockUpdateStatus).toHaveBeenCalledWith("job-gone", "not_found");
  });

  it("keeps the last known status when the climate-api is unreachable", async () => {
    mockListActive.mockResolvedValueOnce([tracked("job-1")]);
    mockGet.mockRejectedValueOnce(makeAxiosError());

    const result = await climateService.listActiveJobs();

    expect(result.jobs).toEqual([tracked("job-1")]);
    expect(mockUpdateStatus).not.toHaveBeenCalled();
  });
});

describe("ClimateService.syncDataset", () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockRecord.mockReset();
  });

  it("forwards Prefer header and normalizes async 202 response by default", async () => {
    mockPost.mockResolvedValueOnce({
      status: 202,
      data: { status: "accepted" },
      headers: { location: "/ingestions/jobs/sync-job-1" },
      config: {} as never,
      statusText: "Accepted",
    });

    const body = { publish: true };
    const response = await climateService.syncDataset(
      "chirps3_precipitation_daily_sle",
      { async: true },
      body
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      jobId: "sync-job-1",
      status: "accepted",
    });
    expect(mockPost).toHaveBeenCalledWith("/sync/chirps3_precipitation_daily_sle", body, {
      headers: { Prefer: "respond-async" },
    });
    expect(mockRecord).toHaveBeenCalledWith(
      "sync-job-1",
      "sync",
      "chirps3_precipitation_daily_sle"
    );
  });
});

describe("ClimateService.planSync", () => {
  beforeEach(() => {
    mockGet.mockReset();
  });

  it("returns sync plan on success", async () => {
    const plan = { source_dataset_id: "chirps3_precipitation_daily", action: "append" };
    mockGet.mockResolvedValueOnce({ data: plan });

    const result = await climateService.planSync("chirps3_precipitation_daily_sle", "2024-12-31");

    expect(result).toEqual(plan);
    expect(mockGet).toHaveBeenCalledWith("/sync/chirps3_precipitation_daily_sle/plan", {
      params: { end: "2024-12-31" },
    });
  });
});
