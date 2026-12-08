import { z } from "zod";
import { assertSafeConnectionUrls } from "./startup-guard.js";

// All settings are read and validated here, once, at startup.
// Nothing else in the app reads process.env directly.

const databaseSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
});

const apiSchema = databaseSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65535).default(3200),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
});

const seedSchema = databaseSchema.extend({
  // Long random value, so the stored hash cannot be guessed back to the key.
  RELAY_DEV_API_KEY: z.string().min(32, "RELAY_DEV_API_KEY must be at least 32 characters"),
});

const outboxRelaySchema = databaseSchema.extend({
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
  // How long to wait between polls when the outbox is empty.
  OUTBOX_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(500),
  // Rows claimed per transaction. Bigger = fewer round trips, but longer row locks.
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  // Publish attempts per row before it is marked failed. With the 60 s retry cap,
  // 20 attempts means a row keeps trying for roughly 15 minutes of failures.
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(20),
});

export type Config = z.infer<typeof apiSchema>;
export type OutboxRelayConfig = z.infer<typeof outboxRelaySchema>;
export type DatabaseConfig = z.infer<typeof databaseSchema>;
export type SeedConfig = z.infer<typeof seedSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// Error messages list setting names only, never their values (values can hold secrets).
function parse<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid settings. ${problems}`);
  }
  assertSafeConnectionUrls(result.data as { DATABASE_URL?: string; REDIS_URL?: string });
  return result.data;
}

/** Settings for the API server. Runs the startup guard. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parse(apiSchema, env);
}

/** Settings for scripts that only need the database (migrations). Runs the startup guard. */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  return parse(databaseSchema, env);
}

/** Settings for the outbox relay worker. Runs the startup guard. */
export function loadOutboxRelayConfig(env: NodeJS.ProcessEnv = process.env): OutboxRelayConfig {
  return parse(outboxRelaySchema, env);
}

/** Settings for the seed script. Runs the startup guard. */
export function loadSeedConfig(env: NodeJS.ProcessEnv = process.env): SeedConfig {
  return parse(seedSchema, env);
}
