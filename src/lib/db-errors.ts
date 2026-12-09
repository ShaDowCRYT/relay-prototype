// Tells "the database cannot be reached right now" apart from every other error, so
// the API can answer 503 (try again later) instead of 500 (something is broken).
// Works on the raw error and on a wrapped one (the pg error kept in error.cause).

// Network errors from Node when the connection cannot be made or is cut.
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENOTFOUND"]);

// Postgres error codes (SQLSTATE) that mean "not available now":
// class 08 = connection exception; 57P01/57P02/57P03 = shutting down / cannot connect now;
// 53300 = too many connections.
const POSTGRES_CODES = new Set(["57P01", "57P02", "57P03", "53300"]);

// Errors from the pg library that have no code, only a message.
const PG_MESSAGES = ["Connection terminated", "timeout exceeded when trying to connect", "Client has encountered a connection error"];

function matches(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === "string" && (NETWORK_CODES.has(code) || POSTGRES_CODES.has(code) || code.startsWith("08"))) {
    return true;
  }
  return typeof message === "string" && PG_MESSAGES.some((m) => message.includes(m));
}

export function isDatabaseUnavailable(error: unknown): boolean {
  if (matches(error)) return true;
  const cause = (error as { cause?: unknown } | null)?.cause;
  return cause !== undefined && matches(cause);
}
