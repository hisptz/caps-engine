import { Handlers } from "@/services/worker/constants/handlers.ts";
import { definePlugin } from "@/shared/handlers/plugin.ts";
import { geoserviceIngestConfigSchema, geoserviceIngestContextSchema } from "./schemas/config.ts";

export default definePlugin({
  key: Handlers.GEOSERVICE_INGEST,
  displayName: "Geoservice Ingest",
  description:
    "Make sure Open Geo Service holds its datasets for a period, downloading whatever is missing",
  tags: ["climate", "geoservice"],
  outputs: { fields: [{ key: "ingested", label: "Datasets downloaded", type: "number" }] },
  schemas: {
    config: geoserviceIngestConfigSchema,
    context: geoserviceIngestContextSchema,
  },
  contextReplaces: ["period"],
  load: async () => (await import("./index.ts")).geoserviceIngest,
});
