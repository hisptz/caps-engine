import { Handlers } from "@/services/worker/constants/handlers.ts";
import { definePlugin } from "@/shared/handlers/plugin.ts";
import { chapEvaluationCreateConfigSchema } from "./schemas/config.ts";

export default definePlugin({
  key: Handlers.CHAP_EVALUATION_CREATE,
  displayName: "Evaluate models",
  description: "Start one CHAP evaluation (backtest) per model on a stored CHAP dataset",
  tags: ["evaluation", "chap"],
  outputs: { fields: [{ key: "modelCount", label: "Models evaluated", type: "number" }] },
  schemas: { config: chapEvaluationCreateConfigSchema },
  load: async () => (await import("./index.ts")).chapEvaluationCreate,
});
