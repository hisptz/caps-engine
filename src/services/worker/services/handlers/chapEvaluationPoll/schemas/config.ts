import { z } from "zod";

export const DEFAULT_EVALUATION_POLL = {
  intervalSeconds: 60,
  timeoutHours: 24,
};

/**
 * How the step waits for the evaluation jobs. Each check reads the status of every job still
 * running; `timeoutHours` is a safety net for jobs left running for good. Evaluations train
 * each model several times, so the defaults are longer than a prediction's.
 */
export const chapEvaluationPollConfigSchema = z.object({
  polling: z
    .object({
      intervalSeconds: z
        .number()
        .int()
        .min(5)
        .max(3600)
        .default(DEFAULT_EVALUATION_POLL.intervalSeconds),
      timeoutHours: z.number().min(0.25).max(168).default(DEFAULT_EVALUATION_POLL.timeoutHours),
    })
    .default(DEFAULT_EVALUATION_POLL),
});
