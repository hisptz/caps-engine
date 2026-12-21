import { createHash } from "node:crypto";
import type { Handlers } from "@/services/worker/constants/handlers.ts";
import type { Dhis2Recipients } from "@/shared/pipeline/notifications.ts";

// ============================================================
// What a workflow template plans: pipelines with their steps, and the merges and connectors
// that join them. The plans are pure; the template service saves them.
// ============================================================

export type TemplateIssue = { path: string; message: string };

export type PlannedStep = {
  name: string;
  description: string;
  handlerKey: Handlers;
  handlerConfig: Record<string, unknown>;
};

export type PlannedPipeline = {
  role: string;
  name: string;
  description: string;
  onFailure: Dhis2Recipients;
  steps: PlannedStep[];
};

/** How one pipeline, or several, lead to the next */
export type PlannedJoin =
  | { key: string; kind: "merge"; name: string; sources: string[]; target: string }
  | {
      key: string;
      kind: "connector";
      name: string;
      source: string;
      target: string;
      requiresApproval?: boolean;
    };

export type TemplatePlan = {
  workflow: { name: string; description: string | null; cronExpr: string | null };
  pipelines: PlannedPipeline[];
  joins: PlannedJoin[];
  join: PlannedJoin | null;
  startOnCreate?: boolean;
};

export type SavedJoin = { kind: "merge" | "connector"; id: string };

/** What a created workflow remembers about the pipelines and joins it was given. */
export type TemplateState = {
  pipelines: Record<string, { id: string; fingerprint: string }>;
  joins: Record<string, SavedJoin>;
};

/** The saved state, including that of workflows saved with a single `join`. */
export function readTemplateState(raw: unknown): TemplateState {
  const state = (raw ?? {}) as {
    pipelines?: TemplateState["pipelines"];
    joins?: TemplateState["joins"];
    join?: SavedJoin | null;
  };
  return {
    pipelines: state.pipelines ?? {},
    joins: state.joins ?? (state.join ? { data: state.join } : {}),
  };
}

/** The pipelines a join connects. */
export function joinRoles(join: PlannedJoin): string[] {
  return join.kind === "merge" ? [...join.sources, join.target] : [join.source, join.target];
}

/** Identifies a pipeline's steps, to notice when someone has changed them by hand. */
export function stepsFingerprint(
  steps: { name: string; handlerKey: string; handlerConfig: unknown }[]
): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, stable(v)])
      );
    }
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(steps.map((s) => [s.name, s.handlerKey, stable(s.handlerConfig ?? {})])))
    .digest("hex")
    .slice(0, 16);
}

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export function listWords(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
