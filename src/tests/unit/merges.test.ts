import { describe, expect, it } from "vitest";
import {
  ConnectorTriggerOn,
  MergeTriggerRule,
  MergeWaitFor,
  PipelineExecutionStatus,
} from "@db/client";
import { decideMerge, mergeSourceContexts } from "@/shared/pipeline/merges.ts";
import { findEntryPipelineIds, mergeEdges } from "@/shared/pipeline/workflows.ts";

const { COMPLETED, FAILED } = PipelineExecutionStatus;
const sources = [
  { pipelineId: "disease", name: "Disease data" },
  { pipelineId: "climate", name: "Climate data" },
];
const deadlineAt = new Date("2026-11-01T12:00:00Z");
const before = new Date("2026-11-01T11:00:00Z");
const after = new Date("2026-11-01T12:00:01Z");

function decide(
  arrivals: { pipelineId: string; status: PipelineExecutionStatus }[],
  opts: { triggerRule?: MergeTriggerRule; now?: Date } = {}
) {
  return decideMerge({
    triggerRule: opts.triggerRule ?? MergeTriggerRule.ALL_SUCCEEDED,
    sources,
    arrivals,
    deadlineAt,
    now: opts.now ?? before,
  });
}

describe("decideMerge", () => {
  it("waits until every source has arrived", () => {
    expect(decide([{ pipelineId: "disease", status: COMPLETED }])).toEqual({ kind: "wait" });
  });

  it("is ready once every source succeeded", () => {
    expect(
      decide([
        { pipelineId: "disease", status: COMPLETED },
        { pipelineId: "climate", status: COMPLETED },
      ])
    ).toEqual({ kind: "ready", status: COMPLETED, pipelineIds: ["disease", "climate"] });
  });

  it("fails straight away when a source fails under All succeeded", () => {
    expect(decide([{ pipelineId: "climate", status: FAILED }])).toEqual({
      kind: "fail",
      reason: "Did not succeed: Climate data",
    });
  });

  it("waits for everyone under All done, then reports the failure as the status", () => {
    const allDone = { triggerRule: MergeTriggerRule.ALL_DONE };
    expect(decide([{ pipelineId: "climate", status: FAILED }], allDone)).toEqual({
      kind: "wait",
    });
    expect(
      decide(
        [
          { pipelineId: "climate", status: FAILED },
          { pipelineId: "disease", status: COMPLETED },
        ],
        allDone
      )
    ).toEqual({ kind: "ready", status: FAILED, pipelineIds: ["disease", "climate"] });
  });

  it("times out after the deadline, naming who is missing", () => {
    expect(decide([{ pipelineId: "disease", status: COMPLETED }], { now: after })).toEqual({
      kind: "time_out",
      reason: "Did not finish in time: Climate data",
    });
  });
});

describe("decideMerge per source", () => {
  const mixed = [
    { pipelineId: "disease", name: "Disease data", on: ConnectorTriggerOn.COMPLETED },
    { pipelineId: "climate", name: "Climate data", on: ConnectorTriggerOn.FAILED },
  ];

  it("lets each source choose the outcome that counts", () => {
    expect(
      decideMerge({
        triggerRule: MergeTriggerRule.ALL_SUCCEEDED,
        sources: mixed,
        arrivals: [
          { pipelineId: "disease", status: COMPLETED },
          { pipelineId: "climate", status: FAILED },
        ],
        deadlineAt,
        now: before,
      })
    ).toEqual({ kind: "ready", status: FAILED, pipelineIds: ["disease", "climate"] });
  });

  it("fails when a source that should fail succeeds", () => {
    expect(
      decideMerge({
        triggerRule: MergeTriggerRule.ALL_SUCCEEDED,
        sources: mixed,
        arrivals: [{ pipelineId: "climate", status: COMPLETED }],
        deadlineAt,
        now: before,
      })
    ).toEqual({ kind: "fail", reason: "Did not fail: Climate data" });
  });

  it("does not count a source before its delay is up", () => {
    const later = new Date("2026-11-01T11:30:00Z");
    const args = {
      triggerRule: MergeTriggerRule.ALL_SUCCEEDED,
      sources,
      arrivals: [
        { pipelineId: "disease", status: COMPLETED },
        { pipelineId: "climate", status: COMPLETED, countsAt: later },
      ],
      deadlineAt,
    };
    expect(decideMerge({ ...args, now: before })).toEqual({ kind: "wait" });
    expect(decideMerge({ ...args, now: later })).toMatchObject({ kind: "ready" });
  });
});

describe("decideMerge with any one", () => {
  const any = (
    arrivals: { pipelineId: string; status: PipelineExecutionStatus }[],
    now: Date = before
  ) =>
    decideMerge({
      triggerRule: MergeTriggerRule.ALL_SUCCEEDED,
      waitFor: MergeWaitFor.ANY,
      sources,
      arrivals,
      deadlineAt,
      now,
    });

  it("starts with the first source that counts", () => {
    expect(any([{ pipelineId: "climate", status: COMPLETED }])).toEqual({
      kind: "ready",
      status: COMPLETED,
      pipelineIds: ["climate"],
    });
  });

  it("keeps waiting while another source could still count", () => {
    expect(any([{ pipelineId: "climate", status: FAILED }])).toEqual({ kind: "wait" });
  });

  it("fails once no source can count", () => {
    expect(
      any([
        { pipelineId: "climate", status: FAILED },
        { pipelineId: "disease", status: FAILED },
      ])
    ).toEqual({
      kind: "fail",
      reason: "None finished as chosen. Did not succeed: Disease data, Climate data",
    });
  });

  it("times out when nothing counted by the deadline", () => {
    expect(any([], after)).toEqual({
      kind: "time_out",
      reason: "None finished in time: Disease data, Climate data",
    });
  });
});

describe("mergeSourceContexts", () => {
  it("puts every source's step results side by side", () => {
    expect(
      mergeSourceContexts([
        { stepOutputs: { s1: { count: 3 } }, other: 1 },
        { stepOutputs: { s2: { imported: 5 } } },
        null,
      ])
    ).toEqual({ stepOutputs: { s1: { count: 3 }, s2: { imported: 5 } } });
  });
});

describe("merges in a workflow", () => {
  it("do not start the run with the pipeline a merge starts", () => {
    expect(
      findEntryPipelineIds(
        ["disease", "climate", "prediction"],
        mergeEdges([
          {
            targetPipelineId: "prediction",
            sources: [{ pipelineId: "disease" }, { pipelineId: "climate" }],
          },
        ])
      )
    ).toEqual(["disease", "climate"]);
  });
});
