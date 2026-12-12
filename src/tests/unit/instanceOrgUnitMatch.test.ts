import type { AxiosInstance } from "axios";
import { describe, expect, it, vi } from "vitest";
import { matchOrgUnits } from "@/services/worker/services/handlers/dhis2InstancePull/utils/orgUnits.ts";

function instanceReturning(units: Array<{ id: string; code?: string }>): AxiosInstance {
  return { get: vi.fn().mockResolvedValue({ data: { organisationUnits: units } }) } as never;
}

describe("matchOrgUnits", () => {
  it("matches by ID only the org units that were asked for", async () => {
    const source = instanceReturning([{ id: "ouA" }, { id: "ouB" }, { id: "ouExtra" }]);

    const matched = await matchOrgUnits(source, ["ouA", "ouB", "ouMissing"], 50);

    expect([...matched.stagingBySource.entries()]).toEqual([
      ["ouA", "ouA"],
      ["ouB", "ouB"],
    ]);
    expect(matched.unmatched).toEqual(["ouMissing"]);
    expect([...matched.sourceUnits.keys()]).toEqual(["ouA", "ouB"]);
  });

  it("matches by code only through the staging org units' own codes", async () => {
    const source = instanceReturning([
      { id: "remoteA", code: "A" },
      { id: "remoteExtra", code: "EXTRA" },
    ]);

    const matched = await matchOrgUnits(source, ["ouA"], 50, new Map([["ouA", "A"]]));

    expect([...matched.stagingBySource.entries()]).toEqual([["remoteA", "ouA"]]);
    expect([...matched.sourceUnits.keys()]).toEqual(["remoteA"]);
  });
});
