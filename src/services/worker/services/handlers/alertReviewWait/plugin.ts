import { Handlers } from "@/services/worker/constants/handlers.ts";
import { definePlugin } from "@/shared/handlers/plugin.ts";
import { alertReviewWaitConfigSchema, alertReviewWaitContextSchema } from "./schemas/config.ts";

export default definePlugin({
  key: Handlers.ALERT_REVIEW_WAIT,
  displayName: "Alert Review Wait",
  description:
    "Waits until every alert of the prediction is approved or declined, then tells the programme officers a bulletin can be generated. Place it last, or in a pipeline of its own: the run stays open while people decide",
  tags: ["prediction", "chap", "bulletin"],
  outputs: {
    fields: [
      { key: "approved", label: "Alerts approved", type: "number" },
      { key: "declined", label: "Alerts declined", type: "number" },
    ],
  },
  schemas: {
    config: alertReviewWaitConfigSchema,
    context: alertReviewWaitContextSchema,
  },
  load: async () => (await import("./index.ts")).alertReviewWait,
});
