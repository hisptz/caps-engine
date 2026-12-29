import { Elysia } from "elysia";
import { openapi } from "@elysiajs/openapi";
import { z } from "zod";
import { version } from "../../../package.json";
import { env, printBanner, serviceLogger } from "@/shared/utils";
import { ServiceType } from "@/shared/constants/service.ts";
import { initializeApiDb } from "@/services/api/utils/db.ts";
import { requestLogger } from "@/services/api/plugins/logger.ts";
import { rateLimiter } from "@/services/api/plugins/rate-limiter.ts";
import { apiTokenAuth } from "@/services/api/plugins/auth.ts";
import { errorHandler } from "@/shared/api/errors.ts";
import { pipelinesModule } from "@/services/api/modules/pipelines/index.ts";
import { schedulesModule } from "@/services/api/modules/schedules/index.ts";
import { connectorsModule } from "@/services/api/modules/connectors/index.ts";
import { workflowsModule } from "@/services/api/modules/workflows/index.ts";
import { mergesModule } from "@/services/api/modules/merges/index.ts";
import { groupsModule } from "@/services/api/modules/groups/index.ts";
import { templatesModule } from "@/services/api/modules/templates/index.ts";
import { climateModule } from "@/services/api/modules/climate/index.ts";
import { monitoringModule } from "@/services/api/modules/monitoring/index.ts";
import { handlersModule } from "@/services/api/modules/handlers/index.ts";
import { evaluationsModule } from "@/services/api/modules/evaluations/index.ts";
import { systemModule } from "@/services/api/modules/system/index.ts";
import { sourceRoutesModule } from "@/services/api/modules/sourceRoutes/index.ts";
import { instancesModule } from "@/services/api/modules/instances/index.ts";
import { programmesModule } from "@/services/api/modules/programmes/index.ts";
import { bulletinTemplatesModule } from "@/services/api/modules/bulletinTemplates/index.ts";
import { bulletinsModule } from "@/services/api/modules/bulletins/index.ts";

initializeApiDb();
serviceLogger.info(ServiceType.API, `Initializing API server`);

if (!env.CAPS_API_TOKEN) {
  serviceLogger.warn(
    ServiceType.API,
    "CAPS_API_TOKEN is not set: the API accepts every request that reaches its port. Set it, and add it to the DHIS2 caps route's auth (api-token)."
  );
}

const app = new Elysia()
  .use(env.CAPS_API_TOKEN ? apiTokenAuth(env.CAPS_API_TOKEN) : new Elysia({ name: "no-auth" }))
  .use(
    openapi({
      documentation: {
        info: {
          title: "CAPS API",
          version,
          description:
            "Climate Automation & Prediction Scheduler; An automation and scheduling layer for climate-informed disease prediction in DHIS2.",
        },
      },
      mapJsonSchema: { zod: z.toJSONSchema },
    })
  )
  .use(requestLogger())
  .use(rateLimiter({ maxRequests: 600 }))
  .onError(errorHandler)
  .use(pipelinesModule)
  .use(schedulesModule)
  .use(connectorsModule)
  .use(workflowsModule)
  .use(mergesModule)
  .use(groupsModule)
  .use(templatesModule)
  .use(climateModule)
  .use(monitoringModule)
  .use(handlersModule)
  .use(evaluationsModule)
  .use(systemModule)
  .use(sourceRoutesModule)
  .use(instancesModule)
  .use(programmesModule)
  .use(bulletinTemplatesModule)
  .use(bulletinsModule);

await printBanner("CAPS API");
const port = Number(env.PORT) || 4000;
app.listen(port, () => {
  serviceLogger.info(ServiceType.API, `Server running on http://localhost:${port}`);
});
