import { z } from "zod";

export const idParams = z.object({ id: z.uuid("Invalid group ID") });

const membersSchema = z
  .array(z.uuid("Invalid pipeline ID"))
  .min(2, "A parallel group starts at least two pipelines")
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length, "Each pipeline can be listed once");

export const listGroupsQuery = z.object({
  workflowId: z.uuid("Invalid workflow ID").optional(),
});

export const createGroupBody = z
  .object({
    name: z.string().min(1).max(255),
    description: z.string().optional(),
    workflowId: z.uuid("Invalid workflow ID"),
    pipelineIds: membersSchema,
  })
  .strict();

/** The workflow cannot change. */
export const updateGroupBody = z
  .object({
    name: z.string().min(1).max(255).optional(),
    description: z.string().nullable().optional(),
    pipelineIds: membersSchema.optional(),
  })
  .strict();

export type ListGroupsQuery = z.infer<typeof listGroupsQuery>;
export type CreateGroupBody = z.infer<typeof createGroupBody>;
export type UpdateGroupBody = z.infer<typeof updateGroupBody>;
