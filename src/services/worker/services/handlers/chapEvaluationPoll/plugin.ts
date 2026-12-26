import { Handlers } from "@/services/worker/constants/handlers.ts";
import { definePlugin } from "@/shared/handlers/plugin.ts";
import { chapEvaluationPollConfigSchema } from "./schemas/config.ts";

export default definePlugin({
  key: Handlers.CHAP_EVALUATION_POLL,
  displayName: "Wait for evaluations",
  description:
    "Wait until every CHAP evaluation job has finished; succeeds when at least one model was evaluated",
  tags: ["evaluation", "chap"],
  outputs: {
    fields: [
      { key: "succeededCount", label: "Models evaluated", type: "number" },
      { key: "failedCount", label: "Models that failed", type: "number" },
    ],
  },
  schemas: { config: chapEvaluationPollConfigSchema },
  load: async () => (await import("./index.ts")).chapEvaluationPoll,
});
