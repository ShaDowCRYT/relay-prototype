import { createApp } from "./api/app.js";
import { PgClientStore } from "./db/clients-repository.js";
import { PgNotificationStore } from "./db/notifications-repository.js";
import { createPool } from "./db/pool.js";
import { loadConfig } from "./lib/config.js";
import { describeError } from "./lib/errors.js";
import { logger } from "./lib/logger.js";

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

  const pool = createPool(config.DATABASE_URL);
  const app = createApp({
    clients: new PgClientStore(pool),
    notifications: new PgNotificationStore(pool),
    checkDatabase: async () => {
      await pool.query("SELECT 1");
    },
  });

  const server = app.listen(config.PORT, () => {
    logger.info("Relay API listening", { port: config.PORT, pid: process.pid });
  });

  const shutdown = (signal: string) => {
    logger.info("Relay API shutting down", { signal });
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
