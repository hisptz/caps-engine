import { z } from "zod";
import type { Prisma } from "@db/client";
import type { Actor } from "@/shared/bulletin/access.ts";

export const CHANNELS = ["email", "whatsapp", "sms", "dhis2"] as const;
export type Channel = (typeof CHANNELS)[number];

/** Someone a certified bulletin goes to, as the app resolved them when it was certified */
export const finalRecipientSchema = z
  .object({
    key: z.string().regex(/^(dhis2:[A-Za-z][A-Za-z0-9]{10}|ext:.{1,100})$/),
    name: z.string().trim().min(1).max(255),
    type: z.enum(["DHIS2_USER", "EXTERNAL"]),
    email: z.string().max(255).nullish(),
    phone: z.string().max(50).nullish(),
    channels: z.array(z.enum(CHANNELS)).min(1).max(CHANNELS.length),
    consent: z.record(z.string(), z.unknown()).nullish(),
  })
  .strict()
  .refine((r) => r.key.startsWith("dhis2:") === (r.type === "DHIS2_USER"), {
    message: "A DHIS2 user's key starts with dhis2:, an external contact's with ext:",
    path: ["key"],
  });
export type FinalRecipient = z.infer<typeof finalRecipientSchema>;

export type BulletinEventType =
  | "GENERATED"
  | "UPDATED"
  | "SUBMITTED"
  | "RETURNED"
  | "CERTIFIED"
  | "WITHDRAWN"
  | "PDF_READY"
  | "PDF_FAILED"
  | "SENDING_STARTED"
  | "DISSEMINATED"
  | "RETRY_STARTED"
  | "CORRECTION_STARTED"
  | "SUPERSEDED";

/** Adds to a bulletin's audit log. Leave the actor out for what CAPS does itself. */
export function recordEvent(
  tx: Prisma.TransactionClient,
  event: { bulletinId: string; type: BulletinEventType; outcome: string; actor?: Actor }
) {
  const { actor, ...data } = event;
  return tx.bulletinEvent.create({
    data: { ...data, callerId: actor?.id, callerUsername: actor?.username },
  });
}
