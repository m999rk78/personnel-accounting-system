import { PublicRequestError } from "./requestErrors.ts";

const safeErrorNames = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError"]);
const safeSystemCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE"]);
const safeDatabaseCodes = new Set(["23505", "23503", "23502", "23514", "22001", "22003", "22007", "22P02", "40001", "40P01", "42P01", "42703", "42501", "53300", "53400", "57014", "57P01", "08000", "08001", "08003", "08004", "08006", "08007", "08P01", "28P01", "28000", "XX000"]);

/** Never log raw messages, SQL, request bodies, URLs, cookies, causes or stacks. */
export function logServerError(operation: string, error: unknown): string {
  const requestId = crypto.randomUUID();
  const candidate = error !== null && typeof error === "object" ? error as { name?: unknown; code?: unknown } : null;
  const kind = typeof candidate?.name === "string" && safeErrorNames.has(candidate.name) ? candidate.name : "Error";
  const code = typeof candidate?.code === "string" && (safeDatabaseCodes.has(candidate.code) || safeSystemCodes.has(candidate.code))
    ? candidate.code : undefined;
  console.error("Application operation failed", { requestId, operation, kind, ...(code ? { code } : {}) });
  return requestId;
}

export function unexpectedErrorResponse(error: unknown, fallback: string, operation: string): Response {
  const requestId = logServerError(operation, error);
  return Response.json({ error: fallback, code: "INTERNAL_ERROR", requestId }, {
    status: 500,
    headers: { "Cache-Control": "no-store" },
  });
}

export function requestErrorResponse(error: unknown, fallback: string, operation: string): Response {
  if (error instanceof PublicRequestError) {
    return Response.json({ error: error.message, code: error.code }, {
      status: error.status,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return unexpectedErrorResponse(error, fallback, operation);
}
