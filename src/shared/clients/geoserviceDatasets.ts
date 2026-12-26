import axios from "axios";
import { DateTime } from "luxon";
import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { ASYNC_PREFER_HEADER, extractAcceptedJobId } from "@/services/api/utils/climate/async.ts";
import { StepPermanentError } from "@/services/worker/types/service.ts";

// ============================================================
// Open Geo Service datasets: what can be ingested, what is, and the two writes CAPS makes:
// ingesting a period of a data source, and saving a dataset's values per feature to a table.
// Both writes run as jobs, polled with `getClimateJob`.
// ============================================================

export type GeoserviceDataSource = { id: string; periodType: string };

/** GET /data-sources: everything this Open Geo Service can ingest. */
export async function listGeoserviceDataSources(): Promise<GeoserviceDataSource[]> {
  type Item = { id?: unknown; period_type?: unknown };
  const { data } = await climateApiClient.get<Item[] | { items?: Item[] }>("/data-sources");
  const items = Array.isArray(data) ? data : (data.items ?? []);
  return items.flatMap(({ id, period_type: periodType }) =>
    typeof id === "string"
      ? [{ id, periodType: typeof periodType === "string" ? periodType.toLowerCase() : "" }]
      : []
  );
}

/** First and last period an ingested dataset holds, named as its source names them. */
export type DatasetCoverage = { start: string; end: string };

/** The coverage of an ingested dataset among `GET /datasets` items; null when not ingested. */
export function coverageOf(
  datasets: Array<Record<string, unknown>>,
  datasetId: string
): DatasetCoverage | null {
  const item = datasets.find((dataset) => dataset.dataset_id === datasetId);
  const temporal = (item?.extent as { temporal?: Partial<DatasetCoverage> } | undefined)?.temporal;
  return typeof temporal?.start === "string" && typeof temporal.end === "string"
    ? { start: temporal.start, end: temporal.end }
    : null;
}

/** The period of a source that holds a date, named as the source names it; null for other types. */
export function sourcePeriod(isoDate: string, periodType: string): string | null {
  switch (periodType) {
    case "daily":
      return isoDate;
    case "monthly":
      return isoDate.slice(0, 7);
    case "weekly":
      return DateTime.fromISO(isoDate, { zone: "utc" }).toFormat("kkkk-'W'WW");
    default:
      return null;
  }
}

/** Whether a dataset's last period comes before the one holding a date. */
export function endsBefore(coverage: DatasetCoverage, isoDate: string): boolean {
  const last = coverage.end.includes("W")
    ? sourcePeriod(isoDate, "weekly")!
    : isoDate.slice(0, coverage.end.length);
  return coverage.end < last;
}

/**
 * An Open Geo Service refusal with its own detail. One that another attempt cannot fix (a bad
 * request, an unknown dataset, a table another writer owns) fails the step for good.
 */
function describeRefusal(action: string, err: unknown): Error {
  if (!axios.isAxiosError(err) || !err.response) {
    const message = err instanceof Error ? err.message : String(err);
    return new Error(`Could not ${action}: ${message}`, { cause: err });
  }
  const { status, data } = err.response as { status: number; data: unknown };
  const detail = (data as { detail?: unknown } | null)?.detail ?? data;
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  const message = `Could not ${action} (${status}): ${text}`;
  const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
  return permanent ? new StepPermanentError(message) : new Error(message, { cause: err });
}

async function startJob(path: string, body: unknown, action: string): Promise<string> {
  let response;
  try {
    response = await climateApiClient.post<unknown>(path, body, {
      headers: { Prefer: ASYNC_PREFER_HEADER },
    });
  } catch (err) {
    throw describeRefusal(action, err);
  }
  const jobId = extractAcceptedJobId(response.status, response.headers);
  if (!jobId) {
    throw new StepPermanentError(
      `Could not ${action}: Open Geo Service did not answer with an ingestion job to follow`
    );
  }
  return jobId;
}

/**
 * POST /ingestions: download `start` to `end` of a data source and publish the dataset. Open Geo
 * Service keeps the periods it already has and fetches only what the wider range adds.
 */
export function startIngestion(range: {
  datasetId: string;
  start: string;
  end: string;
}): Promise<string> {
  const { datasetId, start, end } = range;
  return startJob(
    "/ingestions",
    { dataset_id: datasetId, start, end, publish: true },
    `ingest "${datasetId}"`
  );
}

export type TableSaveRequest = {
  tableId: string;
  name?: string;
  datasetId: string;
  collection: string;
  method: string;
  start: string;
  end: string;
};

/**
 * POST /tables: aggregate a dataset to a feature collection once and save the values. Only the
 * rows of the periods from `start` to `end` are replaced; the table keeps the others.
 */
export async function startTableSave(request: TableSaveRequest): Promise<string> {
  const { tableId, name, datasetId, collection, method, start, end } = request;
  try {
    return await startJob(
      "/tables",
      {
        dataset_id: tableId,
        ...(name ? { name } : {}),
        workflow: {
          id: "aggregate_by_features",
          arguments: {
            dataset_id: datasetId,
            geometries: { from_features: collection },
            method,
          },
        },
        start,
        end,
      },
      `save table "${tableId}"`
    );
  } catch (err) {
    // Versions before POST /tables only know GET /tables/{id}/…
    if (err instanceof StepPermanentError && /\((404|405)\)/.test(err.message)) {
      throw new StepPermanentError(
        "This Open Geo Service cannot save tables (it has no POST /tables). " +
          "Update it to a version from 19 December 2026 or later, then retry."
      );
    }
    throw err;
  }
}
