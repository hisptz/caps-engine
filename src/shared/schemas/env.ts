import { z } from "zod";

/** The geoservice URL used to be CLIMATE_API_BASE_URL; that name is still read when the new one is unset. */
function withLegacyNames(raw: unknown) {
  const vars = raw as Record<string, string | undefined>;
  if (vars.GEOSERVICE_API_BASE_URL || !vars.CLIMATE_API_BASE_URL) return vars;
  return { ...vars, GEOSERVICE_API_BASE_URL: vars.CLIMATE_API_BASE_URL };
}

const envObject = z.object({
  DATABASE_URL: z.url().default("postgres://localhost/caps"),
  PORT: z.coerce.number().default(4000),
  DHIS2_USERNAME: z.string().default("username"),
  DHIS2_PASSWORD: z.string().default("password"),
  DHIS2_BASE_URL: z.url().default("https://localhost:8080"),
  RABBITMQ_URL: z.url().default("amqp://localhost"),
  CHAP_BASE_URL: z.url(),
  CHAP_API_TOKEN: z.string().optional(),
  OUTPUTS_DIR: z.string().default("./outputs"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default(""),
  GEOSERVICE_API_BASE_URL: z.url().default("http://localhost:8001"),
  GEOSERVICE_DHIS2_CONNECTIONS: z.string().default(""),
  CAPS_API_TOKEN: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(32, "CAPS_API_TOKEN must be at least 32 characters").optional()
  ),
  GEOSERVICE_API_TOKEN: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().optional()
  ),
  PDF_RENDERER_URL: z.string().default(""),
});

export const envSchema = z.preprocess(withLegacyNames, envObject);
