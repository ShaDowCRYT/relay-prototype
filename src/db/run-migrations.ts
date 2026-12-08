// CLI: npm run db:migrate
import { loadDatabaseConfig } from "../lib/config.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { runMigrations } from "./migrator.js";
import { createPool } from "./pool.js";

async function main(): Promise<void> {
  const config = loadDatabaseConfig();
  const pool = createPool(config.DATABASE_URL, 1);
  try {
    const applied = await runMigrations(pool);
    logger.info("Migrations finished", { applied, count: applied.length });
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error("Migrations failed", describeError(error));
  process.exit(1);
});
