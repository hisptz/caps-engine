import { z } from "zod";
import { actorSchema } from "@/shared/bulletin/access.ts";
import { STARTERS } from "@/shared/bulletin/starterTemplates.ts";
import { UID_PATTERN } from "@/shared/utils/uid.ts";

const uidSchema = z.string().regex(UID_PATTERN, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

/** HTML up to 10 MB (images are embedded as data URIs) */
export const MAX_TEMPLATE_HTML = 10 * 1024 * 1024;

export const templateIdParams = z.object({ id: uidSchema });
export const templateVersionParams = z.object({ id: uidSchema, v: z.coerce.number().int().min(1) });

const pageSchema = z
  .object({ size: z.literal("A4"), orientation: z.enum(["PORTRAIT", "LANDSCAPE"]) })
  .strict();

const htmlSchema = z.string().min(1).max(MAX_TEMPLATE_HTML);
/** The guided builder's own state, stored as sent */
const builderSchema = z.record(z.string(), z.unknown()).nullable();

/** A new template as version 1, status DRAFT: from a starter layout, or from html */
export const createTemplateBody = z
  .object({
    id: uidSchema.optional(),
    name: z.string().trim().min(1).max(255),
    editor: z.enum(["BUILDER", "CODE"]),
    page: pageSchema.optional(),
    /** Used when html is left out; BLANK holds only the required blocks */
    starter: z.enum(STARTERS).optional(),
    html: htmlSchema.optional(),
    builder: builderSchema.optional(),
    actor: actorSchema,
  })
  .strict();

/** Changing html or page makes the next version; name, editor and builder do not */
export const updateTemplateBody = z
  .object({
    revision: z.number().int().min(1),
    actor: actorSchema,
    name: z.string().trim().min(1).max(255).optional(),
    editor: z.enum(["BUILDER", "CODE"]).optional(),
    page: pageSchema.optional(),
    html: htmlSchema.optional(),
    builder: builderSchema.optional(),
  })
  .strict();

export const validateTemplateBody = z.object({ html: htmlSchema }).strict();

export const templateActionBody = z
  .object({ revision: z.number().int().min(1), actor: actorSchema })
  .strict();

export const listTemplatesQuery = z.object({
  status: z.enum(["DRAFT", "ACTIVE", "INACTIVE"]).optional(),
  /** A programme ID: only the templates it links */
  usedBy: uidSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export type CreateTemplateBody = z.infer<typeof createTemplateBody>;
export type UpdateTemplateBody = z.infer<typeof updateTemplateBody>;
export type TemplateActionBody = z.infer<typeof templateActionBody>;
export type ListTemplatesQuery = z.infer<typeof listTemplatesQuery>;
