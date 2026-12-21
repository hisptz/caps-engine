import { z } from "zod";

export const DEFAULT_PREDICTION_POLL = {
  intervalSeconds: 30,
  timeoutHours: 6,
};

export const predictionPollConfigSchema = z.object({
  polling: z
    .object({
      intervalSeconds: z
        .number()
        .int()
        .min(5)
        .max(3600)
        .default(DEFAULT_PREDICTION_POLL.intervalSeconds),
      timeoutHours: z.number().min(0.25).max(72).default(DEFAULT_PREDICTION_POLL.timeoutHours),
    })
    .default(DEFAULT_PREDICTION_POLL),
  /**
   * When the job succeeds, also read the id of the row it created (GET
   * /v1/jobs/{id}/database_result), e.g. the dataset a chap-dataset-create step imports.
   */
  readResult: z.boolean().default(false),
});

export type PredictionPollConfig = z.infer<typeof predictionPollConfigSchema>;
