// CLI: npm run dev:reset
// LOCAL DEVELOPMENT ONLY. Empties every notification-related table, the BullMQ
// delivery queue, the circuit breakers and the fake-provider switches, so proof and
// load-test numbers start from zero.
// Keeps clients and user_preferences (the seed), and the schema itself.
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { PROVIDERS } from "../adapters/fake-provider.js";
import { setProviderDown } from "../adapters/fake-provider-switch.js";
import { loadOutboxRelayConfig } from "../lib/config.js";
import { assertLocalDevTarget } from "../lib/dev-guard.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { DELIVERY_QUEUE } from "../workers/delivery-queue.js";
import { createPool } from "./pool.js";

// All five go in ONE TRUNCATE statement: they point at each other with foreign keys,
// and Postgres only allows emptying them together.
const TABLES = ["provider_calls", "dead_letters", "deliveries", "outbox", "notifications"] as const;

async function main(): Promise<void> {
  const config = loadOutboxRelayConfig();
  assertLocalDevTarget(config);

  const pool = createPool(config.DATABASE_URL, 1);
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue(DELIVERY_QUEUE, { connection });

  try {
    const before: Record<string, number> = {};
    for (const table of TABLES) {
      const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`);
      before[table] = Number(rows[0]?.n ?? 0);
    }
    const jobsBefore = await queue.count();

    await pool.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY`);
    // force: also removes jobs that are active right now. Stop workers before resetting.
    await queue.obliterate({ force: true });
    // Circuit breakers and the fake providers' down switches live in Redis too; clear
    // them so one run's breaker state never leaks into the next run's numbers.
    const breakerKeys = PROVIDERS.flatMap((p) => [`relay:breaker:${p}`, `relay:breaker:${p}:probe`]);
    for (const provider of PROVIDERS) await setProviderDown(connection, provider, false);
    await connection.del(...breakerKeys);

    logger.info("Dev reset finished", { rowsRemoved: before, queueJobsRemoved: jobsBefore, breakersReset: PROVIDERS });
  } finally {
    await queue.close();
    connection.disconnect();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error("Dev reset refused or failed", describeError(error));
  process.exit(1);
});
