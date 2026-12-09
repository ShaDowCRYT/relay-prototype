import { Redis } from "ioredis";
import { PROVIDERS } from "./adapters/fake-provider.js";
import { createApp } from "./api/app.js";
import { PgClientStore } from "./db/clients-repository.js";
import { PgDeadLetterStore } from "./db/dead-letters-repository.js";
import { PgNotificationStore } from "./db/notifications-repository.js";
import { createPool } from "./db/pool.js";
import { loadConfig } from "./lib/config.js";
import { describeError } from "./lib/errors.js";
import { logger } from "./lib/logger.js";
import { RedisBreakerStore } from "./lib/redis-breaker-store.js";
import { BullMqDeliveryPublisher } from "./workers/delivery-queue.js";

function main(): void {
  let config;
  try {
    // loadConfig runs the startup guard. If a URL points at another
    // project's port, it throws and Relay stops here, before any connection.
    config = loadConfig();
  } catch (error) {
    logger.error("Relay stopped at startup", describeError(error));
    process.exit(1);
  }

  const pool = createPool(config.DATABASE_URL, config.API_DB_POOL_SIZE);
  // Fail fast while Redis is down, so /health answers at once instead of waiting.
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
  redis.on("error", () => undefined); // reconnects on its own; /health reports the outage
  const breakerStore = new RedisBreakerStore(redis);
  const publisher = new BullMqDeliveryPublisher(config.REDIS_URL);

  const app = createApp({
    clients: new PgClientStore(pool),
    notifications: new PgNotificationStore(pool),
    deadLetters: new PgDeadLetterStore(pool),
    publisher,
    checkDatabase: async () => {
      await pool.query("SELECT 1");
    },
    poolStats: () => ({ size: pool.totalCount, max: config.API_DB_POOL_SIZE, idle: pool.idleCount, waiting: pool.waitingCount }),
    readBreakers: async () =>
      Object.fromEntries(await Promise.all(PROVIDERS.map(async (p) => [p, await breakerStore.get(p)] as const))),
  });

  const server = app.listen(config.PORT, () => {
    logger.info("Relay API listening", { port: config.PORT, pid: process.pid });
  });

  const shutdown = (signal: string) => {
    logger.info("Relay API shutting down", { signal });
    server.close(() => {
      void Promise.allSettled([pool.end(), publisher.close()]).finally(() => {
        redis.disconnect();
        process.exit(0);
      });
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
