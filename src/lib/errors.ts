// Turns an error into safe log fields. For wrapped database errors the real
// pg error lives in `error.cause`; we log its code and message, nothing else
// (never the connection string or query parameters).

type PgLikeError = { code?: unknown; message?: unknown };

export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { reason: "Unknown error" };
  }
  const fields: Record<string, unknown> = { name: error.name, reason: error.message };
  const cause = error.cause as PgLikeError | undefined;
  if (cause && typeof cause === "object") {
    if (typeof cause.code === "string") fields.causeCode = cause.code;
    if (typeof cause.message === "string") fields.causeMessage = cause.message;
  }
  return fields;
}
