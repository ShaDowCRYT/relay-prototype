import { describe, expect, it } from "vitest";
import { hashApiKey } from "../src/lib/api-key.js";
import { ConfigError, fakeProviderSwitchAllowed, loadDeliveryWorkerConfig, loadNodeEnv, loadSeedConfig } from "../src/lib/config.js";
import { describeError } from "../src/lib/errors.js";

describe("hashApiKey", () => {
  it("gives the same 64-character hex hash for the same key, and a different one otherwise", () => {
    const hash = hashApiKey("a".repeat(40));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashApiKey("a".repeat(40))).toBe(hash);
    expect(hashApiKey("b".repeat(40))).not.toBe(hash);
  });
});

describe("loadSeedConfig", () => {
  const DATABASE_URL = "postgres://relay@localhost:5441/relay";

  it("rejects a short API key", () => {
    expect(() => loadSeedConfig({ DATABASE_URL, RELAY_DEV_API_KEY: "short" })).toThrow(ConfigError);
  });

  it("never puts the key value in the error message", () => {
    expect(() => loadSeedConfig({ DATABASE_URL, RELAY_DEV_API_KEY: "short-secret" })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("short-secret") }),
    );
  });
});

describe("describeError", () => {
  it("reads code and message from a wrapped pg error in error.cause", () => {
    // Real pg unique-violation shape (fields a pg DatabaseError carries).
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "notifications_client_idempotency_key"'), {
      code: "23505",
      constraint: "notifications_client_idempotency_key",
      severity: "ERROR",
    });
    const wrapped = new Error("Insert failed", { cause: pgError });

    expect(describeError(wrapped)).toEqual({
      name: "Error",
      reason: "Insert failed",
      causeCode: "23505",
      causeMessage: pgError.message,
    });
  });

  it("handles non-Error values", () => {
    expect(describeError("boom")).toEqual({ reason: "Unknown error" });
  });
});

describe("NODE_ENV gate for the fake provider switch", () => {
  const base = { DATABASE_URL: "postgres://relay@localhost:5441/relay", REDIS_URL: "redis://localhost:6391" };

  it("is allowed only in development and test", () => {
    expect(fakeProviderSwitchAllowed("development")).toBe(true);
    expect(fakeProviderSwitchAllowed("test")).toBe(true);
    expect(fakeProviderSwitchAllowed("production")).toBe(false);
  });

  it("a missing NODE_ENV counts as production, so the switch is OFF by default", () => {
    expect(loadDeliveryWorkerConfig(base).NODE_ENV).toBe("production");
    expect(fakeProviderSwitchAllowed(loadDeliveryWorkerConfig(base).NODE_ENV)).toBe(false);
    expect(loadNodeEnv({})).toBe("production");
  });

  it("reads development and test, and rejects anything else", () => {
    expect(loadDeliveryWorkerConfig({ ...base, NODE_ENV: "development" }).NODE_ENV).toBe("development");
    expect(loadNodeEnv({ NODE_ENV: "test" })).toBe("test");
    expect(() => loadDeliveryWorkerConfig({ ...base, NODE_ENV: "staging" })).toThrow(ConfigError);
    expect(() => loadNodeEnv({ NODE_ENV: "dev" })).toThrow(ConfigError);
  });
});
