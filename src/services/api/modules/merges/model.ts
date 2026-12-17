import { z } from "zod";
import { ConnectorTriggerOn, MergeRunStatus, MergeTriggerRule, MergeWaitFor } from "@db/client";
import { validateRule } from "@/shared/pipeline/rules.ts";
import { MAX_MERGE_TIMEOUT_MINUTES } from "@/shared/pipeline/merges.ts";

export const idParams = z.object({ id: z.uuid("Invalid merge ID") });
export const mergeRunIdParams = z.object({ id: z.uuid("Invalid merge run ID") });

const conditionSchema = z
  .unknown()
  .nullable()
  .superRefine((rule, ctx) => {
    const error = rule === null || rule === undefined ? null : validateRule(rule);
    if (error) {
      ctx.addIssue({ code: "custom", message: error });
    }
  });

const sourcesSchema = z
  .array(z.uuid("Invalid source pipeline ID"))
  .min(2, "A connector that waits for all needs at least two pipelines")
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length, "Each source pipeline can be listed once");

/** One source with its own rule: which outcome counts, and how long after it to wait. */
const sourceSchema = z
  .object({
    pipelineId: z.uuid("Invalid source pipeline ID"),
    /** null = follow the connector's triggerRule */
    on: z.enum(ConnectorTriggerOn).nullable().default(null),
    delayMinutes: z.number().int().min(0).max(MAX_MERGE_TIMEOUT_MINUTES).default(0),
  })
  .strict();

const detailedSourcesSchema = z
  .array(sourceSchema)
  .min(2, "A connector that waits for several needs at least two pipelines")
  .max(20)
  .refine(
    (sources) => new Set(sources.map((s) => s.pipelineId)).size === sources.length,
    "Each source pipeline can be listed once"
  );

export type MergeSourceInput = z.infer<typeof sourceSchema>;

/** Give either sourcePipelineIds (all following triggerRule) or sources (each with its own rule). */
function oneWayOfListingSources(
  body: { sourcePipelineIds?: unknown; sources?: unknown },
  ctx: z.RefinementCtx,
  required: boolean
) {
  const both = body.sourcePipelineIds !== undefined && body.sources !== undefined;
  const neither = body.sourcePipelineIds === undefined && body.sources === undefined;
  if (both || (required && neither)) {
    ctx.addIssue({
      code: "custom",
      path: ["sources"],
      message: "Give either sourcePipelineIds or sources",
    });
  }
}

export const listMergesQuery = z.object({
  workflowId: z.uuid("Invalid workflow ID").optional(),
  /** Merges that wait for this pipeline or start it */
  pipelineId: z.uuid("Invalid pipeline ID").optional(),
});

export const createMergeBody = z
  .object({
    name: z.string().min(1).max(255),
    description: z.string().optional(),
    workflowId: z.uuid("Invalid workflow ID"),
    sourcePipelineIds: sourcesSchema.optional(),
    sources: detailedSourcesSchema.optional(),
    targetPipelineId: z.uuid("Invalid target pipeline ID"),
    triggerRule: z.enum(MergeTriggerRule).default(MergeTriggerRule.ALL_SUCCEEDED),
    waitFor: z.enum(MergeWaitFor).default(MergeWaitFor.ALL),
    timeoutMinutes: z.number().int().min(1).max(MAX_MERGE_TIMEOUT_MINUTES).default(1440),
    condition: conditionSchema.optional(),
    isActive: z.boolean().default(true),
  })
  .strict()
  .superRefine((body, ctx) => oneWayOfListingSources(body, ctx, true));

/** The workflow cannot change. */
export const updateMergeBody = z
  .object({
    name: z.string().min(1).max(255).optional(),
    description: z.string().nullable().optional(),
    sourcePipelineIds: sourcesSchema.optional(),
    sources: detailedSourcesSchema.optional(),
    targetPipelineId: z.uuid("Invalid target pipeline ID").optional(),
    triggerRule: z.enum(MergeTriggerRule).optional(),
    waitFor: z.enum(MergeWaitFor).optional(),
    timeoutMinutes: z.number().int().min(1).max(MAX_MERGE_TIMEOUT_MINUTES).optional(),
    condition: conditionSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .superRefine((body, ctx) => oneWayOfListingSources(body, ctx, false));

export const listMergeRunsQuery = z.object({
  status: z.enum(MergeRunStatus).optional(),
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(25),
});

export type ListMergesQuery = z.infer<typeof listMergesQuery>;
export type CreateMergeBody = z.infer<typeof createMergeBody>;
export type UpdateMergeBody = z.infer<typeof updateMergeBody>;
export type ListMergeRunsQuery = z.infer<typeof listMergeRunsQuery>;
