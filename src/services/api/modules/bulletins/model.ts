import { z } from "zod";
import { BulletinDeliveryStatus, BulletinStatus } from "@db/client";
import { actorSchema } from "@/shared/bulletin/access.ts";
import { CHANNELS, finalRecipientSchema } from "@/shared/bulletin/bulletins.ts";
import { UID_PATTERN } from "@/shared/utils/uid.ts";

const uidSchema = z.string().regex(UID_PATTERN, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});
const name = z.string().trim().min(1).max(255);
const reason = z.string().trim().min(1).max(5000);
const revision = z.number().int().min(1);
/** The app's own data, stored as sent */
const opaque = z.record(z.string(), z.unknown());

export const bulletinIdParams = z.object({ id: uidSchema });

const alertDecisionSchema = z
  .object({
    orgUnitId: z.string().min(1).max(100),
    orgUnitName: name,
    period: z.string().max(50).optional(),
    level: z.string().min(1).max(100),
    decision: z.enum(["APPROVED", "DECLINED"]),
    reason: z.string().max(5000).nullish(),
    by: opaque.nullish(),
    at: z.string().max(50).nullish(),
  })
  .strict();

const sourceSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("PREDICTION"),
      predictionSetupId: z.string().min(1).max(100),
      chapRunId: z.string().min(1).max(255),
      acceptedBy: opaque.nullish(),
      /** Every alert the run raised, decided; one still pending blocks generating */
      alertDecisions: z.array(alertDecisionSchema).max(10_000).default([]),
      forecastWindow: z.string().max(100).nullish(),
      dataPeriod: z.string().max(100).nullish(),
    })
    .strict(),
  z.object({ type: z.literal("ROUTINE") }).strict(),
]);

const recipientsSchema = z
  .object({
    lists: z
      .array(z.object({ id: z.string().min(1).max(100), name, count: z.number().int().min(0) }))
      .max(200)
      .default([]),
    added: z.array(opaque).max(5000).default([]),
    removed: z.array(opaque).max(5000).default([]),
  })
  .strict();

const channelsSchema = z.array(z.enum(CHANNELS)).max(CHANNELS.length);

export const generateBody = z
  .object({
    /** The app may choose the ID, which makes a repeated create safe */
    id: uidSchema.optional(),
    programmeId: uidSchema,
    templateId: uidSchema,
    orgUnit: z.object({ id: uidSchema, name, level: z.number().int().min(1).max(20) }).strict(),
    period: z.string().min(1).max(50),
    title: name,
    source: sourceSchema,
    content: opaque,
    recipients: recipientsSchema.default({ lists: [], added: [], removed: [] }),
    channels: channelsSchema.default([]),
    actor: actorSchema,
  })
  .strict();

export const saveBody = z
  .object({
    revision,
    title: name.optional(),
    content: opaque.optional(),
    recipients: recipientsSchema.optional(),
    channels: channelsSchema.optional(),
    actor: actorSchema,
  })
  .strict();

export const actorBody = z.object({ actor: actorSchema }).strict();
export const submitBody = z.object({ revision, actor: actorSchema }).strict();
export const returnBody = z.object({ revision, note: reason, actor: actorSchema }).strict();
export const withdrawBody = z.object({ reason, actor: actorSchema }).strict();

export const certifyBody = z
  .object({
    revision,
    /** Self-contained: styles inline, charts as SVG or images */
    html: z.string().min(1),
    recipients: z.array(finalRecipientSchema).min(1).max(10_000),
    confirmed: z.literal(true),
    actor: actorSchema,
  })
  .strict();

export const correctBody = z
  .object({
    id: uidSchema.optional(),
    reason,
    /** FRESH: the app sends newly filled content */
    startFrom: z.enum(["CERTIFIED_COPY", "FRESH"]),
    content: opaque.nullish(),
    actor: actorSchema,
  })
  .strict()
  .refine((body) => body.startFrom !== "FRESH" || body.content, {
    message: "A fresh correction needs content",
    path: ["content"],
  });

export const disseminateBody = z
  .object({ mode: z.enum(["RETRY_FAILED", "ALL"]), actor: actorSchema })
  .strict();

/** `?status=DRAFT,IN_REVIEW`; Elysia hands over several values as a list, one as a string */
const commaSeparated = <T>(item: z.ZodType<T, string>) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((value) => [value].flat().filter(Boolean))
    .pipe(z.array(item).max(500))
    .optional();

export const listQuery = z.object({
  programme: commaSeparated(uidSchema),
  template: uidSchema.optional(),
  status: commaSeparated(z.enum(BulletinStatus)),
  orgUnit: commaSeparated(uidSchema),
  period: z.string().max(50).optional(),
  chapRunId: commaSeparated(z.string().max(255)),
  changedSince: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const deliveriesQuery = z.object({ status: z.enum(BulletinDeliveryStatus).optional() });
export const lastDeliveryBody = z
  .object({ keys: z.array(z.string().min(1).max(110)).max(10_000) })
  .strict();

export const renderBody = z
  .object({
    html: z.string().min(1),
    page: z
      .object({ size: z.literal("A4"), orientation: z.enum(["PORTRAIT", "LANDSCAPE"]) })
      .strict()
      .default({ size: "A4", orientation: "PORTRAIT" }),
  })
  .strict();

export type GenerateBody = z.infer<typeof generateBody>;
export type SaveBody = z.infer<typeof saveBody>;
export type SubmitBody = z.infer<typeof submitBody>;
export type ReturnBody = z.infer<typeof returnBody>;
export type WithdrawBody = z.infer<typeof withdrawBody>;
export type CertifyBody = z.infer<typeof certifyBody>;
export type CorrectBody = z.infer<typeof correctBody>;
export type DisseminateBody = z.infer<typeof disseminateBody>;
export type ListQuery = z.infer<typeof listQuery>;
export type DeliveriesQuery = z.infer<typeof deliveriesQuery>;
export type RenderBody = z.infer<typeof renderBody>;
