import { Elysia } from "elysia";
import { createHash, timingSafeEqual } from "node:crypto";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";
import type { ApiErrorBody } from "@/shared/api/errors.ts";

/**
 * Open without a token: the API reference describes an open-source API.
 * Everything else, /system/info included (it reports on DHIS2 and CHAP), needs the token.
 */
export const OPEN_PATHS = new Set(["/openapi", "/openapi/json"]);

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * The token a request carries: `Authorization: Bearer <token>`, or `Authorization: ApiToken
 * <token>`, which is what a DHIS2 route with auth type `api-token` sends.
 */
export function presentedToken(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  const match = authorization?.match(/^(?:ApiToken|Bearer)\s+(.+)$/i);
  return match?.[1]?.trim();
}

/** Constant-time comparison (both sides hashed, so lengths never leak). */
export function tokenMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

/**
 * Requires the API token on every request, before routing, so a route added later is gated
 * without anyone having to remember to. The DHIS2 "caps" route adds the token, so the app keeps
 * working through staging while anyone else who reaches the port is refused.
 */
export function apiTokenAuth(token: string) {
  return new Elysia({ name: "api-token-auth" }).onRequest(({ request, set }) => {
    if (request.method === "OPTIONS") return undefined;
    if (OPEN_PATHS.has(new URL(request.url).pathname)) return undefined;
    if (tokenMatches(presentedToken(request), token)) return undefined;
    set.status = 401;
    set.headers["WWW-Authenticate"] = "Bearer";
    return {
      error: "Missing or invalid API token",
      code: ApiErrorCode.UNAUTHORIZED,
    } satisfies ApiErrorBody;
  });
}
