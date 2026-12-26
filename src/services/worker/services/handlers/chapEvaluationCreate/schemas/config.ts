import { z } from "zod";

/** Weather providers that read the forecast window's own observations can't predict later. */
export const NON_FORECASTING_WEATHER_PROVIDERS = new Set(["observed"]);

export const chapEvaluationCreateConfigSchema = z
  .object({
    /** Run name; each backtest is named `<name>/<model>` in CHAP */
    name: z.string().min(1),
    /** Configured models, by CHAP id or name */
    modelIds: z.array(z.union([z.number().int().positive(), z.string().min(1)])).min(1),
    /** Dataset column the models predict */
    targetColumn: z.string().min(1).default("disease_cases"),
    datasetId: z.number().int().positive().optional(),
    nPeriods: z.number().int().min(1).default(3),
    nSplits: z.number().int().min(1).default(7),
    stride: z.number().int().min(1).default(1),
    nRetrain: z.number().int().min(1).default(1),
    /** Same provider the routine predictions will use, so the scores reflect them */
    futureWeatherProvider: z.string().min(1).default("climatology"),
  })
  .refine(({ nRetrain, nSplits }) => nRetrain <= nSplits, {
    message: "Can't train more often than there are splits",
    path: ["nRetrain"],
  })
  .refine(
    ({ futureWeatherProvider }) => !NON_FORECASTING_WEATHER_PROVIDERS.has(futureWeatherProvider),
    {
      message:
        "This weather provider reads the forecast window's own data, so a setup made from these evaluations could not predict. Use climatology or another forecasting provider.",
      path: ["futureWeatherProvider"],
    }
  );

export type ChapEvaluationCreateConfig = z.infer<typeof chapEvaluationCreateConfigSchema>;
