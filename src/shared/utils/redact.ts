/**
 * Log redaction. Axios errors carry their request config (basic auth, bearer token headers)
 * and the raw request/response objects; logging one as metadata would write the DHIS2
 * password or CHAP token to the log files. Every log entry goes through `redactForLog`.
 */

const SECRET_KEY =
  /^(auth|authorization|proxy-authorization|password|passwd|secret|token|access_?token|refresh_?token|api[-_]?key|x-api-key|cookie|set-cookie|client_?secret)$/i;
const MAX_DEPTH = 8;
export const REDACTED = "[redacted]";

function isAxiosError(value: object): value is {
  isAxiosError: true;
  message: string;
  code?: string;
  config?: { method?: string; url?: string; baseURL?: string };
  response?: { status?: number; statusText?: string; data?: unknown };
} {
  return (value as { isAxiosError?: unknown }).isAxiosError === true;
}

/** The parts of an axios error worth keeping: what was asked, and what came back. */
function summarizeAxiosError(err: object): Record<string, unknown> {
  if (!isAxiosError(err)) return {};
  return {
    name: "AxiosError",
    message: err.message,
    code: err.code,
    request: [err.config?.method?.toUpperCase(), err.config?.baseURL, err.config?.url]
      .filter(Boolean)
      .join(" "),
    status: err.response?.status,
    statusText: err.response?.statusText,
    data: err.response?.data,
  };
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  if (depth > MAX_DEPTH) return "[truncated]";
  seen.add(value);
  try {
    if (isAxiosError(value)) return walk(summarizeAxiosError(value), depth + 1, seen);
    if (value instanceof Error) {
      const out: Record<string, unknown> = { name: value.name, message: value.message };
      if (value.stack) out.stack = value.stack;
      for (const [key, inner] of Object.entries(value)) {
        out[key] = SECRET_KEY.test(key) ? REDACTED : walk(inner, depth + 1, seen);
      }
      if (value.cause !== undefined) out.cause = walk(value.cause, depth + 1, seen);
      return out;
    }
    if (Array.isArray(value)) return value.map((inner) => walk(inner, depth + 1, seen));
    if (value instanceof Date || Buffer.isBuffer(value)) return value;
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      // Sockets, requests, streams and the like: never useful in a log line
      return `[${(value as { constructor?: { name?: string } }).constructor?.name ?? "object"}]`;
    }
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? REDACTED : walk(inner, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** A copy of `value` with secrets replaced and axios errors reduced to a summary. */
export function redactForLog(value: unknown): unknown {
  return walk(value, 0, new WeakSet());
}

/**
 * Redacts a winston info object in place, keeping its symbol keys (level, splat) and its
 * level and message. Winston copies an Error passed as metadata onto the info object, so
 * an axios error's `config`, `request` and `response` arrive here as top-level keys.
 */
export function redactLogInfo<T extends Record<string | symbol, unknown>>(info: T): T {
  const axiosLike = (info as { isAxiosError?: unknown }).isAxiosError === true;
  for (const key of Object.keys(info)) {
    if (key === "level" || key === "message") continue;
    if (axiosLike && (key === "config" || key === "request" || key === "response")) {
      continue;
    }
    (info as Record<string, unknown>)[key] = SECRET_KEY.test(key)
      ? REDACTED
      : redactForLog(info[key]);
  }
  if (axiosLike) {
    const summary = summarizeAxiosError(info);
    delete (info as Record<string, unknown>).config;
    delete (info as Record<string, unknown>).request;
    delete (info as Record<string, unknown>).response;
    delete (info as Record<string, unknown>).isAxiosError;
    (info as Record<string, unknown>).axios = redactForLog({
      request: summary.request,
      status: summary.status,
      statusText: summary.statusText,
      data: summary.data,
    });
  }
  return info;
}
