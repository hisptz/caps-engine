import { Handlers } from "@/services/worker/constants/handlers.ts";
import { definePlugin } from "@/shared/handlers/plugin.ts";
import { chapDatasetCreateConfigSchema, chapDatasetCreateContextSchema } from "./schemas/config.ts";

export default definePlugin({
  key: Handlers.CHAP_DATASET_CREATE,
  displayName: "Build CHAP dataset",
  description:
    "Read each column from DHIS2 analytics or Open Geo Service and store them as a CHAP dataset",
  tags: ["dataset", "chap"],
  outputs: {
    fields: [
      { key: "orgUnitCount", label: "Org units sent", type: "number" },
      { key: "observationCount", label: "Values sent", type: "number" },
    ],
  },
  schemas: {
    config: chapDatasetCreateConfigSchema,
    context: chapDatasetCreateContextSchema,
  },
  contextReplaces: ["period"],
  load: async () => (await import("./index.ts")).chapDatasetCreate,
});
