import { describe, expect, it } from "vitest";
import { assertLocalDevTarget, DevGuardError } from "../src/lib/dev-guard.js";

const LOCAL_DB = "postgres://relay@localhost:5441/relay";
const LOCAL_REDIS = "redis://localhost:6391";

describe("assertLocalDevTarget (dev:reset lock)", () => {
  it("allows Relay's local Docker services", () => {
    expect(() => assertLocalDevTarget({ DATABASE_URL: LOCAL_DB, REDIS_URL: LOCAL_REDIS })).not.toThrow();
    expect(() =>
      assertLocalDevTarget({ DATABASE_URL: "postgres://relay@127.0.0.1:5441/relay", REDIS_URL: "redis://127.0.0.1:6391" }),
    ).not.toThrow();
  });

  it.each([
    ["a hosted database", { DATABASE_URL: "postgres://relay@db.example.com:5441/relay", REDIS_URL: LOCAL_REDIS }],
    ["a local database on another port", { DATABASE_URL: "postgres://relay@localhost:5440/relay", REDIS_URL: LOCAL_REDIS }],
    ["a database URL with no port", { DATABASE_URL: "postgres://relay@localhost/relay", REDIS_URL: LOCAL_REDIS }],
    ["a hosted Redis", { DATABASE_URL: LOCAL_DB, REDIS_URL: "rediss://cache.example.com:6391" }],
    ["a local Redis on another port", { DATABASE_URL: LOCAL_DB, REDIS_URL: "redis://localhost:6390" }],
    ["a value that is not a URL", { DATABASE_URL: "nope", REDIS_URL: LOCAL_REDIS }],
  ])("refuses %s", (_label, env) => {
    expect(() => assertLocalDevTarget(env)).toThrow(DevGuardError);
  });

  it("never puts the URL in the error message", () => {
    const hosted = ["postgres://relay", "fake-password@db.example.com:5441/relay"].join(":");
    expect(() => assertLocalDevTarget({ DATABASE_URL: hosted, REDIS_URL: LOCAL_REDIS })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("fake-password") }),
    );
  });
});
