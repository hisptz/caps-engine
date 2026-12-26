import { Handlers } from "@/services/worker/constants/handlers.ts";
import { definePlugin } from "@/shared/handlers/plugin.ts";
import {
  geoserviceTableSaveConfigSchema,
  geoserviceTableSaveContextSchema,
} from "./schemas/config.ts";

export default definePlugin({
  key: Handlers.GEOSERVICE_TABLE_SAVE,
  displayName: "Geoservice Table Save",
  description:
    "Aggregate Open Geo Service datasets to areas such as districts and keep the values in Open Geo Service tables",
  tags: ["climate", "geoservice"],
  outputs: {
    fields: [
      { key: "tables", label: "Tables saved", type: "number" },
      { key: "count", label: "Values for DHIS2", type: "number" },
    ],
  },
  schemas: {
    config: geoserviceTableSaveConfigSchema,
    context: geoserviceTableSaveContextSchema,
  },
  contextReplaces: ["period"],
  load: async () => (await import("./index.ts")).geoserviceTableSave,
});
