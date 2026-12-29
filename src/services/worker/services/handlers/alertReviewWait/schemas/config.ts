import { z } from "zod";

export const alertReviewWaitContextSchema = z.object({
  predictionId: z.string().min(1).optional(),
  predictionSetupId: z.number().int().optional(),
});

export const alertReviewWaitConfigSchema = alertReviewWaitContextSchema.extend({
  intervalMinutes: z.number().int().min(1).max(1440).default(5),
  timeoutDays: z.number().min(1).max(90).default(14),
  notify: z.boolean().default(true),
});
