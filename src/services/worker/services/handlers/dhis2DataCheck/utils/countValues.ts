import { chunk } from "lodash-es";
import { dhis2RestClient } from "@/shared/clients/dhis.ts";

type DataValueRow = { dataElement: string; orgUnit: string; period: string };

export type DataValueCount = {
  /** Data element × org unit × period combinations with at least one value */
  found: number;
  /** Every combination asked for */
  expected: number;
  /** found / expected, as a percentage with one decimal */
  completeness: number;
};

/** Repeat each key per value (DHIS2 reads `orgUnit=a&orgUnit=b`, not `orgUnit[]=`). */
function query(params: Record<string, string[]>): string {
  const search = new URLSearchParams();
  for (const [key, values] of Object.entries(params)) {
    for (const value of values) search.append(key, value);
  }
  return search.toString();
}

/** Percentage with one decimal; 0 when nothing was expected. */
export function completenessPercent(found: number, expected: number): number {
  return expected === 0 ? 0 : Math.round((found / expected) * 1000) / 10;
}

/**
 * Count which of the data elements have a value for each org unit and period, reading the values
 * as entered (dataValueSets), not analytics, which lags until analytics runs.
 */
export async function countDataValues(args: {
  dataElements: string[];
  orgUnits: string[];
  periods: string[];
  chunkOrgUnits: number;
}): Promise<DataValueCount> {
  const wanted = {
    dataElements: new Set(args.dataElements),
    orgUnits: new Set(args.orgUnits),
    periods: new Set(args.periods),
  };
  // One entry per data element, org unit and period that has a value (any category option)
  const present = new Set<string>();
  for (const orgUnitChunk of chunk(args.orgUnits, args.chunkOrgUnits)) {
    const { data } = await dhis2RestClient.get<{ dataValues?: DataValueRow[] }>(
      `/dataValueSets?${query({
        dataElement: args.dataElements,
        orgUnit: orgUnitChunk,
        period: args.periods,
      })}`
    );
    for (const value of data.dataValues ?? []) {
      if (
        wanted.dataElements.has(value.dataElement) &&
        wanted.orgUnits.has(value.orgUnit) &&
        wanted.periods.has(value.period)
      ) {
        present.add(`${value.dataElement}|${value.orgUnit}|${value.period}`);
      }
    }
  }
  const expected = args.dataElements.length * args.orgUnits.length * args.periods.length;
  return {
    found: present.size,
    expected,
    completeness: completenessPercent(present.size, expected),
  };
}
