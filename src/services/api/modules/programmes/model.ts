import { z } from "zod";
import { actorSchema, programmeRolesSchema } from "@/shared/bulletin/access.ts";
import { RISK_STATUSES, STATUS_ROLES } from "@/shared/bulletin/programmeChecks.ts";
import { UID_PATTERN } from "@/shared/utils/uid.ts";

const uidSchema = z.string().regex(UID_PATTERN, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

export const programmeIdParams = z.object({ id: uidSchema });

export const CHANNELS = ["email", "whatsapp", "sms", "dhis2"] as const;

const predictionSetupSchema = z
  .object({ id: z.string().min(1).max(100), name: z.string().min(1).max(255) })
  .strict();

const observedDataSchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    role: z.enum([...STATUS_ROLES, "OTHER", "CLIMATE"]),
    unit: z.string().max(50).optional(),
    dataItem: z
      .object({
        id: z.string().min(1).max(100),
        name: z.string().min(1).max(255),
        type: z.enum(["DATA_ELEMENT", "INDICATOR", "PROGRAM_INDICATOR", "DATA_ELEMENT_OPERAND"]),
      })
      .strict(),
    aggregation: z.enum(["SUM", "AVERAGE", "LAST", "MIN", "MAX", "COUNT"]),
  })
  .strict();

const actionSchema = z
  .object({
    /** "ALL", or an org unit level such as "DISTRICT" */
    level: z.string().trim().min(1).max(50),
    status: z.enum(RISK_STATUSES),
    /** May use {district_name}, {forecast_month}, {peak_median}, {threshold}; stored as written */
    text: z.string().max(5000),
  })
  .strict();

const templateLinkSchema = z
  .object({
    templateId: uidSchema,
    predictionSetupId: z.string().min(1).max(100).nullable().default(null),
    orgUnitLevel: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("SETUP_LEVEL") }).strict(),
      z
        .object({
          mode: z.literal("OFFICER_SELECTS"),
          levels: z.array(z.number().int().min(1).max(10)).min(1).max(10),
        })
        .strict(),
    ]),
    defaultRecipientListId: z.string().min(1).max(100).nullable().default(null),
    defaultChannels: z.array(z.enum(CHANNELS)).max(CHANNELS.length).default([]),
  })
  .strict();

const programmeFields = {
  name: z.string().trim().min(1).max(255),
  icon: z.string().max(100).nullable(),
  periodType: z.enum(["WEEKLY", "MONTHLY", "QUARTERLY"]).nullable(),
  roles: programmeRolesSchema,
  separateCertifier: z.boolean(),
  setupStep: z.number().int().min(1).max(6).nullable(),
  predictionSetup: z.array(predictionSetupSchema).max(50),
  observedData: z.array(observedDataSchema).max(200),
  actions: z.array(actionSchema).max(200),
  templates: z.array(templateLinkSchema).max(50),
};

/** Step 1 (Basics): starts the programme as SETUP, at step 1 */
export const createProgrammeBody = z
  .object({
    /** The app may choose the ID, which makes a repeated create safe */
    id: uidSchema.optional(),
    name: programmeFields.name,
    source: z.enum(["CHAP", "ROUTINE"]),
    icon: programmeFields.icon.optional(),
    periodType: programmeFields.periodType.optional(),
    roles: programmeRolesSchema.optional(),
    separateCertifier: z.boolean().optional(),
    actor: actorSchema,
  })
  .strict();

/** Save any part. Lists replace the stored list as a whole. */
export const updateProgrammeBody = z
  .object({
    revision: z.number().int().min(1),
    actor: actorSchema,
    source: z.enum(["CHAP", "ROUTINE"]).optional(),
    name: programmeFields.name.optional(),
    icon: programmeFields.icon.optional(),
    periodType: programmeFields.periodType.optional(),
    roles: programmeFields.roles.optional(),
    separateCertifier: programmeFields.separateCertifier.optional(),
    setupStep: programmeFields.setupStep.optional(),
    predictionSetup: programmeFields.predictionSetup.optional(),
    observedData: programmeFields.observedData.optional(),
    actions: programmeFields.actions.optional(),
    templates: programmeFields.templates.optional(),
  })
  .strict();

export const programmeActionBody = z
  .object({ revision: z.number().int().min(1), actor: actorSchema })
  .strict();

export const deleteProgrammeBody = z.object({ actor: actorSchema }).strict();

export const listProgrammesQuery = z.object({
  status: z.enum(["SETUP", "ACTIVE", "INACTIVE"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export type CreateProgrammeBody = z.infer<typeof createProgrammeBody>;
export type UpdateProgrammeBody = z.infer<typeof updateProgrammeBody>;
export type ProgrammeActionBody = z.infer<typeof programmeActionBody>;
export type ListProgrammesQuery = z.infer<typeof listProgrammesQuery>;
export type TemplateLinkInput = z.infer<typeof templateLinkSchema>;
export type ObservedDataInput = z.infer<typeof observedDataSchema>;
export type ActionInput = z.infer<typeof actionSchema>;
