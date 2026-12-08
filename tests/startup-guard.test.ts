import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/lib/config.js";
import { assertSafeConnectionUrls, StartupGuardError } from "../src/lib/startup-guard.js";

// Fake URLs only. No real credentials, no .env needed.
const SAFE_DB = "postgres://relay@localhost:5441/relay";
const SAFE_REDIS = "redis://localhost:6391";

describe("startup guard", () => {
  it("allows Relay's own ports (5441 and 6391)", () => {
    expect(() =>
      assertSafeConnectionUrls({ DATABASE_URL: SAFE_DB, REDIS_URL: SAFE_REDIS }),
    ).not.toThrow();
  });

  it.each([
    ["DATABASE_URL", "postgres://relay@localhost:5432/relay", 5432],
    ["DATABASE_URL", "postgresql://relay@127.0.0.1:5433/relay", 5433],
    ["REDIS_URL", "redis://localhost:6379", 6379],
    ["REDIS_URL", "rediss://cache.example.com:6379", 6379],
  ] as const)("blocks %s on port %s", (key, url, port) => {
    const env = { DATABASE_URL: SAFE_DB, REDIS_URL: SAFE_REDIS, [key]: url };
    expect(() => assertSafeConnectionUrls(env)).toThrow(StartupGuardError);
    expect(() => assertSafeConnectionUrls(env)).toThrow(`${key} points to port ${port}`);
  });

  it("blocks a URL with no port, because it falls back to the default port", () => {
    expect(() => assertSafeConnectionUrls({ REDIS_URL: "redis://localhost" })).toThrow(
      "REDIS_URL points to port 6379",
    );
    expect(() =>
      assertSafeConnectionUrls({ DATABASE_URL: "postgres://relay@localhost/relay" }),
    ).toThrow("DATABASE_URL points to port 5432");
  });

  it("never puts the URL (which may hold a password) in the error message", () => {
    // Built from pieces so the repo's secret scan does not flag this fake value.
    const secretUrl = ["postgres://relay", "not-a-real-password@localhost:5432/relay"].join(":");
    try {
      assertSafeConnectionUrls({ DATABASE_URL: secretUrl });
      expect.unreachable("guard should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(StartupGuardError);
      expect((error as Error).message).not.toContain("not-a-real-password");
      expect((error as Error).message).not.toContain(secretUrl);
    }
  });

  it("rejects a value that is not a URL", () => {
    expect(() => assertSafeConnectionUrls({ REDIS_URL: "not a url" })).toThrow(
      "REDIS_URL is not a valid URL",
    );
  });
});

describe("loadConfig", () => {
  it("returns settings and defaults PORT to 3200", () => {
    const config = loadConfig({ DATABASE_URL: SAFE_DB, REDIS_URL: SAFE_REDIS });
    expect(config.PORT).toBe(3200);
  });

  it("stops when a required setting is missing", () => {
    expect(() => loadConfig({ REDIS_URL: SAFE_REDIS })).toThrow(ConfigError);
  });

  it("runs the startup guard", () => {
    expect(() =>
      loadConfig({ DATABASE_URL: SAFE_DB, REDIS_URL: "redis://localhost:6379" }),
    ).toThrow(StartupGuardError);
  });
});
