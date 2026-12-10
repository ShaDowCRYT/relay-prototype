import { z } from "zod";
import { assertSafeConnectionUrls } from "./startup-guard.js";

// All settings are read and validated here, once, at startup.
// Nothing else in the app reads process.env directly.

const databaseSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
});

const apiSchema = databaseSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65535).default(3200),
  // Database connections the API may hold. Postgres allows 100 in total, shared with
  // the outbox relay and the delivery workers. Tunable for load tests.
  API_DB_POOL_SIZE: z.coerce.number().int().min(1).max(80).default(10),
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

// BullMQ's job lock (30 s by default). A dead worker's job is re-run only after this.
export const BULLMQ_LOCK_MS = 30_000;

const rate = z.coerce.number().min(0).max(1);

// Missing means "production": anything that only exists for drills stays OFF unless
// someone deliberately says development or test.
const nodeEnv = z.enum(["development", "test", "production"]).default("production");
export type NodeEnv = z.infer<typeof nodeEnv>;

/** The fake providers' Redis on/off switch is a drill tool: only in development or test. */
export function fakeProviderSwitchAllowed(env: NodeEnv): boolean {
  return env === "development" || env === "test";
}

const nodeEnvSchema = z.object({ NODE_ENV: nodeEnv });

const deliveryWorkerSchema = databaseSchema
  .extend({
    NODE_ENV: nodeEnv,
    REDIS_URL: z.string().min(1, "REDIS_URL is required"),
    DELIVERY_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
    // Give up on one provider call after this long (then the delivery is marked failed).
    DELIVERY_SEND_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(2000),
    // How long a worker's claim on a delivery lasts. Must be longer than a send
    // (so a slow send is not taken over) and shorter than BullMQ's job lock (so when a
    // dead worker's job is re-run, its old claim has already run out).
    DELIVERY_LEASE_MS: z.coerce.number().int().min(1000).max(BULLMQ_LOCK_MS - 1000).default(15_000),
    FAKE_FAIL_RATE: rate.default(0.3),
    FAKE_TIMEOUT_RATE: rate.default(0.05),
    FAKE_LATENCY_MS: z.coerce.number().int().min(0).max(10_000).default(100),
    // Retry: total attempts per delivery, and the backoff waits between them (~1s, 2s, 4s, 8s).
    RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    RETRY_BASE_MS: z.coerce.number().int().min(1).max(60_000).default(1000),
    RETRY_MAX_DELAY_MS: z.coerce.number().int().min(1).max(600_000).default(30_000),
    RETRY_JITTER_RATIO: rate.default(0.2),
    // Circuit breaker: failures in a row that open it, and how long it stays open.
    BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(1000).default(5),
    BREAKER_OPEN_MS: z.coerce.number().int().min(500).max(600_000).default(10_000),
    // Callers refused by a breaker come back after its wait PLUS a random extra of up to
    // this fraction of the wait, so they do not all wake together (the breaker stampede).
    BREAKER_WAIT_JITTER_RATIO: rate.default(0.5),
    // A delivery refused by a breaker again and again waits twice as long each time, up
    // to this. Cuts the short re-runs during a long outage; the price is that after the
    // provider recovers, a delivery may notice up to this much later.
    BREAKER_MAX_DEFERRAL_MS: z.coerce.number().int().min(1000).max(600_000).default(60_000),
    // If the breaker's state cannot be read from Redis within this time, the breaker
    // fails CLOSED (no provider call) and the delivery waits BREAKER_UNAVAILABLE_RETRY_MS.
    BREAKER_REDIS_TIMEOUT_MS: z.coerce.number().int().min(50).max(10_000).default(500),
    BREAKER_UNAVAILABLE_RETRY_MS: z.coerce.number().int().min(500).max(600_000).default(5000),
    // Recovery: a pending delivery this overdue (with no live claim) gets a fresh job.
    RECOVERY_STUCK_MS: z.coerce.number().int().min(5000).max(3_600_000).default(60_000),
    RECOVERY_INTERVAL_MS: z.coerce.number().int().min(5000).max(3_600_000).default(60_000),
    // Outbox drain during recovery uses the relay's settings.
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
    OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(20),
    // NEGATIVE CONTROL ONLY. "true" turns OFF two duplicate protections on purpose, to
    // prove the Phase 4 checks can actually catch duplicates: the fake providers ignore
    // the idempotency key, and the worker skips its claim (lease). Refused outside
    // development or test (see the refine below). Never set this anywhere real.
    UNSAFE_NO_DEDUPE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  })
  .refine((c) => !c.UNSAFE_NO_DEDUPE || fakeProviderSwitchAllowed(c.NODE_ENV), {
    message: "UNSAFE_NO_DEDUPE=true is only allowed with NODE_ENV=development or test",
    path: ["UNSAFE_NO_DEDUPE"],
  })
  .refine((c) => c.DELIVERY_LEASE_MS > c.DELIVERY_SEND_TIMEOUT_MS * 2, {
    message: "DELIVERY_LEASE_MS must be more than twice DELIVERY_SEND_TIMEOUT_MS",
    path: ["DELIVERY_LEASE_MS"],
  })
  .refine((c) => c.FAKE_FAIL_RATE + c.FAKE_TIMEOUT_RATE <= 1, {
    message: "FAKE_FAIL_RATE + FAKE_TIMEOUT_RATE must be at most 1",
    path: ["FAKE_FAIL_RATE"],
  });

export type Config = z.infer<typeof apiSchema>;
export type DeliveryWorkerConfig = z.infer<typeof deliveryWorkerSchema>;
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

/** Settings for the delivery worker. Runs the startup guard. */
export function loadDeliveryWorkerConfig(env: NodeJS.ProcessEnv = process.env): DeliveryWorkerConfig {
  return parse(deliveryWorkerSchema, env);
}

/** Just NODE_ENV (for drill scripts). Missing means production. */
export function loadNodeEnv(env: NodeJS.ProcessEnv = process.env): NodeEnv {
  const result = nodeEnvSchema.safeParse(env);
  if (!result.success) throw new ConfigError("Invalid settings. NODE_ENV must be development, test, or production");
  return result.data.NODE_ENV;
}

/** Settings for the seed script. Runs the startup guard. */
export function loadSeedConfig(env: NodeJS.ProcessEnv = process.env): SeedConfig {
  return parse(seedSchema, env);
}
