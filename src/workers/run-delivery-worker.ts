// CLI: npm run worker:delivery
// Takes delivery jobs from the BullMQ queue and delivers each notification.
// Safe to run several copies: the deliveries table decides who sends what, and the
// circuit breakers are shared through Redis.
import { DelayedError, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import type { ChannelAdapter } from "../adapters/channel-adapter.js";
import { createFakeEmail, createFakePush, PROVIDERS } from "../adapters/fake-provider.js";
import { downSwitch } from "../adapters/fake-provider-switch.js";
import { PgDeliveryStore, PgProviderCallLog } from "../db/deliveries-repository.js";
import { PgOutboxStore } from "../db/outbox-repository.js";
import { createPool } from "../db/pool.js";
import type { Channel } from "../domain/channel-strategy.js";
import { CircuitBreaker } from "../domain/circuit-breaker.js";
import { BULLMQ_LOCK_MS, fakeProviderSwitchAllowed, loadDeliveryWorkerConfig } from "../lib/config.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { RedisBreakerStore } from "../lib/redis-breaker-store.js";
import { processNotification, type DeliveryDeps } from "./delivery-processor.js";
import { BullMqDeliveryPublisher, DELIVERY_QUEUE, deliveryJobSchema } from "./delivery-queue.js";
import { recover } from "./recovery.js";

async function main(): Promise<void> {
  const config = loadDeliveryWorkerConfig();
  if (config.UNSAFE_NO_DEDUPE) {
    logger.warn("UNSAFE_NO_DEDUPE is ON (negative control): providers ignore idempotency keys and the claim is skipped. Duplicates WILL happen.");
  }
  // Each job may touch the database a few times at once (one per channel).
  const pool = createPool(config.DATABASE_URL, Math.min(config.DELIVERY_CONCURRENCY * 2, 20));
  // BullMQ's own connection: it must wait for Redis to come back, never give up.
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  // The breaker's (and drill switch's) connection must do the opposite: answer at once
  // while Redis is down, so the breaker can fail closed instead of the worker hanging.
  const fastFail = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
  fastFail.on("error", () => undefined); // it reconnects by itself; failures show up as "unavailable"
  const store = new PgDeliveryStore(pool);

  // The Redis on/off switch is a drill tool: only honoured in development or test.
  const switchOn = fakeProviderSwitchAllowed(config.NODE_ENV);
  const fake = {
    log: new PgProviderCallLog(pool),
    failRate: config.FAKE_FAIL_RATE,
    timeoutRate: config.FAKE_TIMEOUT_RATE,
    latencyMs: config.FAKE_LATENCY_MS,
    ignoreIdempotencyKey: config.UNSAFE_NO_DEDUPE,
  };
  const adapters = new Map<Channel, ChannelAdapter>([
    ["push", createFakePush(switchOn ? { ...fake, isDown: downSwitch(fastFail, "fake-push") } : fake)],
    ["email", createFakeEmail(switchOn ? { ...fake, isDown: downSwitch(fastFail, "fake-email") } : fake)],
  ]);
  const breakerStore = new RedisBreakerStore(fastFail);
  const breakerOptions = {
    failureThreshold: config.BREAKER_FAILURE_THRESHOLD,
    openMs: config.BREAKER_OPEN_MS,
    probeTtlMs: config.DELIVERY_SEND_TIMEOUT_MS * 2,
    storeTimeoutMs: config.BREAKER_REDIS_TIMEOUT_MS,
    waitJitterRatio: config.BREAKER_WAIT_JITTER_RATIO,
    unavailableRetryMs: config.BREAKER_UNAVAILABLE_RETRY_MS,
  };
  const breakers = new Map(PROVIDERS.map((p) => [p, new CircuitBreaker(p, breakerStore, breakerOptions)] as const));

  const deps: DeliveryDeps = {
    store,
    adapters,
    breakers,
    retry: {
      maxAttempts: config.RETRY_MAX_ATTEMPTS,
      baseDelayMs: config.RETRY_BASE_MS,
      maxDelayMs: config.RETRY_MAX_DELAY_MS,
      jitterRatio: config.RETRY_JITTER_RATIO,
    },
    sendTimeoutMs: config.DELIVERY_SEND_TIMEOUT_MS,
    leaseMs: config.DELIVERY_LEASE_MS,
    maxBreakerDeferralMs: config.BREAKER_MAX_DEFERRAL_MS,
    unsafeSkipClaim: config.UNSAFE_NO_DEDUPE,
  };

  const worker = new Worker(
    DELIVERY_QUEUE,
    async (job: Job, token?: string) => {
      const { notificationId } = deliveryJobSchema.parse(job.data);
      const started = Date.now();
      // Rule 11: every job attempt is logged.
      logger.info("Delivery job started", { jobId: job.id, notificationId, attempt: job.attemptsMade + 1 });
      try {
        const result = await processNotification(deps, notificationId);
        logger.info("Delivery job finished", { jobId: job.id, notificationId, durationMs: Date.now() - started, result });
        if (result.kind === "processed" && result.resumeAt) {
          // A retry wait, a breaker wait, or quiet hours: run this same job again then.
          // Channels already finished are skipped next time by their delivery row.
          await job.moveToDelayed(result.resumeAt.getTime(), token);
          throw new DelayedError();
        }
        return result;
      } catch (error) {
        if (!(error instanceof DelayedError)) {
          logger.error("Delivery job error", { jobId: job.id, notificationId, ...describeError(error) });
        }
        throw error;
      }
    },
    { connection, concurrency: config.DELIVERY_CONCURRENCY, lockDuration: BULLMQ_LOCK_MS },
  );

  worker.on("ready", () => {
    logger.info("Delivery worker started", {
      pid: process.pid,
      concurrency: config.DELIVERY_CONCURRENCY,
      leaseMs: config.DELIVERY_LEASE_MS,
      failRate: config.FAKE_FAIL_RATE,
      timeoutRate: config.FAKE_TIMEOUT_RATE,
      retryMaxAttempts: config.RETRY_MAX_ATTEMPTS,
      breakerThreshold: config.BREAKER_FAILURE_THRESHOLD,
      breakerOpenMs: config.BREAKER_OPEN_MS,
      breakerMaxDeferralMs: config.BREAKER_MAX_DEFERRAL_MS,
      nodeEnv: config.NODE_ENV,
      fakeProviderSwitch: switchOn ? "enabled" : "disabled",
      unsafeNoDedupe: config.UNSAFE_NO_DEDUPE,
    });
  });
  worker.on("error", (error) => logger.error("Delivery worker error", describeError(error)));

  // Recovery: once at startup, then on a timer.
  const publisher = new BullMqDeliveryPublisher(config.REDIS_URL);
  const recoveryDeps = {
    outbox: new PgOutboxStore(pool),
    outboxOptions: { limit: config.OUTBOX_BATCH_SIZE, maxAttempts: config.OUTBOX_MAX_ATTEMPTS },
    stuck: store,
    publisher,
    stuckMs: config.RECOVERY_STUCK_MS,
  };
  const runRecovery = async (when: string) => {
    try {
      const result = await recover(recoveryDeps);
      logger.info("Recovery run", { when, ...result });
    } catch (error) {
      logger.error("Recovery run failed", { when, ...describeError(error) });
    }
  };
  await runRecovery("startup");
  const timer = setInterval(() => void runRecovery("interval"), config.RECOVERY_INTERVAL_MS);

  const stop = async (signal: string) => {
    logger.info("Delivery worker stopping", { signal });
    clearInterval(timer);
    await worker.close();
    await publisher.close();
    connection.disconnect();
    fastFail.disconnect();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGINT", (signal) => void stop(signal));
  process.on("SIGTERM", (signal) => void stop(signal));
}

main().catch((error: unknown) => {
  logger.error("Delivery worker crashed", describeError(error));
  process.exit(1);
});
