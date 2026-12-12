import { describe, expect, it } from "vitest";
import { envSchema } from "@/shared/schemas/env.ts";

const base = { CHAP_BASE_URL: "http://chap:8000" };

describe("env: geoservice variable names", () => {
  it("reads GEOSERVICE_API_BASE_URL", () => {
    const env = envSchema.parse({ ...base, GEOSERVICE_API_BASE_URL: "http://geo:8000" });
    expect(env.GEOSERVICE_API_BASE_URL).toBe("http://geo:8000");
  });

  it("falls back to the old CLIMATE_API_BASE_URL", () => {
    const env = envSchema.parse({ ...base, CLIMATE_API_BASE_URL: "http://old:8000" });
    expect(env.GEOSERVICE_API_BASE_URL).toBe("http://old:8000");
  });

  it("prefers the new name when both are set", () => {
    const env = envSchema.parse({
      ...base,
      GEOSERVICE_API_BASE_URL: "http://geo:8000",
      CLIMATE_API_BASE_URL: "http://old:8000",
    });
    expect(env.GEOSERVICE_API_BASE_URL).toBe("http://geo:8000");
  });

  it("defaults when neither is set and treats an empty token as unset", () => {
    const env = envSchema.parse({ ...base, GEOSERVICE_API_TOKEN: "" });
    expect(env.GEOSERVICE_API_BASE_URL).toBe("http://localhost:8001");
    expect(env.GEOSERVICE_API_TOKEN).toBeUndefined();
  });
});
