// CLI: npm run worker:outbox
// Polls the outbox forever and publishes delivery jobs. Safe to run several copies.
import { setTimeout as sleep } from "node:timers/promises";
import { PgOutboxStore } from "../db/outbox-repository.js";
import { createPool } from "../db/pool.js";
import { loadOutboxRelayConfig } from "../lib/config.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { BullMqDeliveryPublisher } from "./delivery-queue.js";
import { relayOnce } from "./outbox-relay.js";

const MAX_ERROR_BACKOFF_MS = 5000;

async function main(): Promise<void> {
  const config = loadOutboxRelayConfig();
  const pool = createPool(config.DATABASE_URL, 2);
  const store = new PgOutboxStore(pool);
  const publisher = new BullMqDeliveryPublisher(config.REDIS_URL);

  let running = true;
  const stop = (signal: string) => {
    logger.info("Outbox relay stopping", { signal });
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // On startup this naturally re-publishes anything left pending by a crash.
  logger.info("Outbox relay started", {
    pid: process.pid,
    batchSize: config.OUTBOX_BATCH_SIZE,
    pollMs: config.OUTBOX_POLL_MS,
    maxAttempts: config.OUTBOX_MAX_ATTEMPTS,
  });

  const options = { limit: config.OUTBOX_BATCH_SIZE, maxAttempts: config.OUTBOX_MAX_ATTEMPTS };
  let errorBackoffMs = config.OUTBOX_POLL_MS;
  while (running) {
    try {
      const result = await relayOnce(store, publisher, options);
      errorBackoffMs = config.OUTBOX_POLL_MS;
      if (result.claimed > 0) {
        logger.info("Outbox batch", result);
      }
      // A full, clean batch means more may be waiting: go again at once. Otherwise rest.
      const hadFailure = result.retried + result.gaveUp > 0;
      if (result.claimed < config.OUTBOX_BATCH_SIZE || hadFailure) {
        await sleep(config.OUTBOX_POLL_MS);
      }
    } catch (error) {
      // Usually the database is unreachable. Wait longer each time, up to a limit.
      logger.error("Outbox relay poll failed", describeError(error));
      await sleep(errorBackoffMs);
      errorBackoffMs = Math.min(errorBackoffMs * 2, MAX_ERROR_BACKOFF_MS);
    }
  }

  await publisher.close();
  await pool.end();
  logger.info("Outbox relay stopped");
}

main().catch((error: unknown) => {
  logger.error("Outbox relay crashed", describeError(error));
  process.exit(1);
});
