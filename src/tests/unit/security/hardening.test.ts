import path from "node:path";
import { describe, it, expect } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { resolveOutputFile } from "@/services/worker/utils/dataValueSetFile.ts";
import { StepPermanentError } from "@/services/worker/types/service.ts";
import { assertRoutePath, createRouteClient } from "@/shared/clients/dhis.ts";
import { redactForLog, redactLogInfo, REDACTED } from "@/shared/utils/redact.ts";
import { apiTokenAuth, presentedToken, tokenMatches } from "@/services/api/plugins/auth.ts";
import {
  connectorQueueMessageSchema,
  InvalidMessageError,
  parseMessage,
  stepJobMessageSchema,
  stepResultMessageSchema,
} from "@/shared/pipeline/messages.ts";
import { env } from "@/shared/utils/env.ts";
import { Elysia } from "elysia";

const UUID_A = "0b6c2f1e-7d8a-4c3b-9e2f-1a2b3c4d5e6f";
const UUID_B = "1c7d3a2f-8e9b-4d4c-8f3a-2b3c4d5e6f70";

describe("resolveOutputFile", () => {
  it("resolves a plain file name inside OUTPUTS_DIR", () => {
    expect(resolveOutputFile("pull-1.json")).toBe(path.resolve(env.OUTPUTS_DIR, "pull-1.json"));
  });

  it.each(["../etc/passwd.json", "/etc/passwd", "sub/file.json", "..", ".", "a\\..\\b.json", ""])(
    "refuses %j",
    (name) => {
      expect(() => resolveOutputFile(name)).toThrow(StepPermanentError);
    }
  );
});

describe("route paths", () => {
  it.each(["system/info", "analytics/dataValueSet.json?dimension=dx:a", "/api/x", "a/..b/c"])(
    "allows %j",
    (url) => {
      expect(() => assertRoutePath(url)).not.toThrow();
    }
  );

  it.each([
    "../../users",
    "a/../../me",
    "%2e%2e/me",
    ".%2E/me",
    "a\\b",
    "https://evil.example/x",
    "javascript:alert(1)",
  ])("refuses %j", (url) => {
    expect(() => assertRoutePath(url)).toThrow(/must stay under the route/);
  });

  it("never sends a request to an absolute URL", async () => {
    const client = createRouteClient("caps-src-test");
    const requested: string[] = [];
    client.defaults.adapter = (config) => {
      requested.push(`${config.baseURL ?? ""}|${config.url ?? ""}`);
      return Promise.resolve({
        data: {},
        status: 200,
        statusText: "OK",
        headers: {},
        config,
      });
    };
    await expect(client.get("https://evil.example/collect")).rejects.toThrow();
    expect(requested).toEqual([]);
  });
});

describe("log redaction", () => {
  function axiosError() {
    const config = {
      method: "get",
      baseURL: "https://dhis2.example/api",
      url: "system/info",
      auth: { username: "caps", password: "s3cret" },
      headers: new AxiosHeaders({ Authorization: "Bearer chap-token" }),
    };
    return new AxiosError(
      "Request failed",
      "ERR_BAD_RESPONSE",
      config as never,
      {},
      {
        status: 500,
        statusText: "Server Error",
        data: { message: "boom" },
        headers: {},
        config: config as never,
      }
    );
  }

  it("never keeps credentials from an axios error", () => {
    const out = JSON.stringify(redactForLog({ err: axiosError() }));
    expect(out).not.toContain("s3cret");
    expect(out).not.toContain("chap-token");
    expect(out).toContain("system/info");
    expect(out).toContain("500");
  });

  it("redacts an axios error passed as winston metadata", () => {
    const err = axiosError();
    // What winston builds from logger.info("Failed", err): the error's own fields, copied
    const info: Record<string, unknown> = { ...err, isAxiosError: true };
    info.level = "info";
    info.message = "Failed";
    const out = JSON.stringify(redactLogInfo(info));
    expect(out).not.toContain("s3cret");
    expect(out).not.toContain("chap-token");
  });

  it("replaces secret-looking keys anywhere", () => {
    expect(redactForLog({ a: { password: "x", token: "y", nested: [{ apiKey: "z" }] } })).toEqual({
      a: { password: REDACTED, token: REDACTED, nested: [{ apiKey: REDACTED }] },
    });
  });
});

describe("API token auth", () => {
  const token = "k".repeat(40);
  const app = new Elysia()
    .use(apiTokenAuth(token))
    .get("/pipelines", () => "ok")
    .get("/openapi/json", () => ({}));

  it.each([
    [{}, 401],
    [{ authorization: "Bearer wrong" }, 401],
    [{ authorization: `Basic ${token}` }, 401],
    [{ "x-caps-api-key": token }, 401],
    [{ authorization: `ApiToken ${token}` }, 200],
    [{ authorization: `Bearer ${token}` }, 200],
  ])("headers %j → %i", async (headers, status) => {
    const res = await app.handle(new Request("http://caps/pipelines", { headers }));
    expect(res.status).toBe(status);
  });

  it("refuses unknown routes too, without revealing them", async () => {
    const res = await app.handle(new Request("http://caps/nope"));
    expect(res.status).toBe(401);
  });

  it("leaves the API reference open", async () => {
    const res = await app.handle(new Request("http://caps/openapi/json"));
    expect(res.status).toBe(200);
  });

  it("compares tokens of any length safely", () => {
    expect(tokenMatches(undefined, token)).toBe(false);
    expect(tokenMatches("short", token)).toBe(false);
    expect(
      presentedToken(new Request("http://x", { headers: { authorization: "Basic abc" } }))
    ).toBeUndefined();
  });
});

describe("queue messages", () => {
  it("refuses a step result without a step attempt id", () => {
    expect(() =>
      parseMessage(
        "pipeline.step-results",
        stepResultMessageSchema,
        JSON.stringify({ executionId: UUID_A })
      )
    ).toThrow(InvalidMessageError);
  });

  it("refuses non-JSON and non-uuid ids", () => {
    expect(() => parseMessage("q", stepJobMessageSchema, "{")).toThrow(InvalidMessageError);
    expect(() =>
      parseMessage(
        "q",
        stepJobMessageSchema,
        JSON.stringify({ executionId: "x", stepExecutionId: UUID_B })
      )
    ).toThrow(InvalidMessageError);
  });

  it("parses a connector or a merge message", () => {
    expect(connectorQueueMessageSchema.parse({ connectorRunId: UUID_A })).toEqual({
      connectorRunId: UUID_A,
    });
    expect(connectorQueueMessageSchema.parse({ mergeRunId: UUID_B })).toEqual({
      mergeRunId: UUID_B,
    });
    expect(connectorQueueMessageSchema.safeParse({}).success).toBe(false);
  });
});
