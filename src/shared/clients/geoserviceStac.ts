import axios from "axios";
import { climateApiClient } from "@/shared/clients/climateApi.ts";
import { logger } from "@/shared/utils/logger.ts";
import { describeError } from "@/shared/utils/error.ts";

/**
 * Reads geoservice's STAC catalog by following its links, so CAPS does not depend on where a
 * version keeps its collections:
 *
 * - `/stac/collections/{id}` (Open Climate Service 0.1)
 * - `/stac/{id}/collection.json` (0.2.0)
 * - `/stac/{kind}/{id}/collection.json`, listed by a sub-catalog per kind (after 0.2.0)
 */

const STAC_ROOT = "/stac/";
const CATALOG_PATH = `${STAC_ROOT}catalog.json`;
/** The root, its sub-catalogs, and one level to spare. */
const MAX_CATALOG_DEPTH = 3;

type StacDocument = { links?: Array<{ rel?: string; href?: string }> };

export type StacCollectionRef = { datasetId: string; path: string };

/**
 * A link's path on geoservice, or null when it leaves the STAC catalog. Only the path is kept, as
 * an absolute link carries geoservice's public address, which CAPS may not be able to reach.
 */
function resolveStacPath(href: string, documentPath: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(href, `http://geoservice${documentPath}`).pathname;
  } catch {
    return null;
  }
  const start = pathname.indexOf(STAC_ROOT);
  return start === -1 ? null : pathname.slice(start).replace(/\/+$/, "");
}

function datasetIdFromPath(path: string): string {
  const segment = path
    .replace(/\/collection\.json$/, "")
    .split("/")
    .at(-1)!;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function fetchDocument(path: string): Promise<unknown> {
  return (await climateApiClient.get<unknown>(path)).data;
}

/** Every collection the catalog lists. A sub-catalog that cannot be read is logged and skipped. */
export async function listStacCollectionRefs(): Promise<StacCollectionRef[]> {
  const seen = new Set([CATALOG_PATH]);

  async function walk(path: string, depth: number): Promise<StacCollectionRef[]> {
    const catalog = (await fetchDocument(path)) as StacDocument | null;
    const children = (catalog?.links ?? []).flatMap((link) => {
      const child = link.rel === "child" && link.href ? resolveStacPath(link.href, path) : null;
      if (!child || seen.has(child)) return [];
      seen.add(child);
      return [child];
    });
    const found = await Promise.all(
      children.map(async (child): Promise<StacCollectionRef[]> => {
        if (!child.endsWith("/catalog.json")) {
          return [{ datasetId: datasetIdFromPath(child), path: child }];
        }
        if (depth >= MAX_CATALOG_DEPTH) return [];
        try {
          return await walk(child, depth + 1);
        } catch (err) {
          logger.warn(`Skipping STAC catalog ${child}: ${describeError(err)}`);
          return [];
        }
      })
    );
    return found.flat();
  }

  return walk(CATALOG_PATH, 1);
}

/** The collection under its plain dataset id: newer geoservices write `{kind}/{id}` as its STAC id. */
async function fetchCollection({ datasetId, path }: StacCollectionRef): Promise<unknown> {
  const collection = await fetchDocument(path);
  return typeof collection === "object" && collection !== null
    ? { ...collection, id: datasetId }
    : collection;
}

/** Every published collection. One that cannot be read is logged and left out. */
export async function listStacCollections(): Promise<unknown[]> {
  const refs = await listStacCollectionRefs();
  const results = await Promise.allSettled(refs.map(fetchCollection));
  return results.flatMap((result, index) => {
    if (result.status === "fulfilled") return [result.value];
    logger.warn(
      `Skipping STAC collection ${refs[index]!.datasetId}: ${describeError(result.reason)}`
    );
    return [];
  });
}

/** One dataset's published collection, or null when the catalog does not have it. */
export async function getStacCollection(datasetId: string): Promise<unknown> {
  const ref = (await listStacCollectionRefs()).find((item) => item.datasetId === datasetId);
  if (!ref) return null;
  try {
    return await fetchCollection(ref);
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) return null;
    throw err;
  }
}
