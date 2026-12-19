import { describe, expect, it } from "vitest";
import { isDatabaseUnavailable } from "../src/lib/db-errors.js";

// Real error shapes (rule 4): what pg and Node actually throw.
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code, severity: "FATAL" });
const netError = (code: string) => Object.assign(new Error(`connect ${code} 127.0.0.1:5441`), { code, errno: -4078, syscall: "connect" });

describe("isDatabaseUnavailable (503 instead of 500)", () => {
  it.each([
    ["Postgres shutting down (57P01, seen in the Phase 5b check)", pgError("57P01", "terminating connection due to administrator command")],
    ["Postgres starting up (57P03)", pgError("57P03", "the database system is starting up")],
    ["too many connections (53300)", pgError("53300", "sorry, too many clients already")],
    ["a connection exception (08006)", pgError("08006", "connection failure")],
    ["connection refused (ECONNREFUSED)", netError("ECONNREFUSED")],
    ["connection reset (ECONNRESET)", netError("ECONNRESET")],
    ["pg: connection terminated (no code)", new Error("Connection terminated unexpectedly")],
    ["pg pool: connect timeout (no code)", new Error("timeout exceeded when trying to connect")],
  ])("yes: %s", (_label, error) => {
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it("yes: the same error wrapped, with the pg error in error.cause", () => {
    expect(isDatabaseUnavailable(new Error("Insert failed", { cause: pgError("57P01", "terminating connection") }))).toBe(true);
  });

  it.each([
    ["a unique violation (23505): a real bug or race, not an outage", pgError("23505", "duplicate key value violates unique constraint")],
    ["a syntax error (42601)", pgError("42601", "syntax error at or near")],
    ["a plain programming error", new TypeError("Cannot read properties of undefined")],
    ["not an error at all", "boom"],
    ["null", null],
  ])("no: %s", (_label, error) => {
    expect(isDatabaseUnavailable(error)).toBe(false);
  });
});
