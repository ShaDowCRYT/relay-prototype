// CLI: npm run db:seed
// Creates (or updates) one demo client and 1,000 test users with preferences.
// Safe to run again: it upserts, so no duplicates appear.
import { hashApiKey } from "../lib/api-key.js";
import { loadSeedConfig } from "../lib/config.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { createPool } from "./pool.js";
import { buildSeedPreferences, SEED_CLIENT_ID, SEED_CLIENT_NAME } from "./seed-data.js";

async function main(): Promise<void> {
  const config = loadSeedConfig();
  const pool = createPool(config.DATABASE_URL, 1);
  const prefs = buildSeedPreferences();

  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // The key itself comes from .env and is never stored or logged; only its hash is saved.
      await client.query(
        `INSERT INTO clients (id, name, api_key_hash) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, api_key_hash = EXCLUDED.api_key_hash`,
        [SEED_CLIENT_ID, SEED_CLIENT_NAME, hashApiKey(config.RELAY_DEV_API_KEY)],
      );

      // One statement for all 1,000 users: unnest turns the arrays into rows.
      await client.query(
        `INSERT INTO user_preferences
           (client_id, user_id, push, email, sms, whatsapp, quiet_hours_start, quiet_hours_end, time_zone)
         SELECT $1, * FROM unnest(
           $2::text[], $3::boolean[], $4::boolean[], $5::boolean[], $6::boolean[],
           $7::time[], $8::time[], $9::text[])
         ON CONFLICT (client_id, user_id) DO UPDATE SET
           push = EXCLUDED.push, email = EXCLUDED.email, sms = EXCLUDED.sms,
           whatsapp = EXCLUDED.whatsapp, quiet_hours_start = EXCLUDED.quiet_hours_start,
           quiet_hours_end = EXCLUDED.quiet_hours_end, time_zone = EXCLUDED.time_zone,
           updated_at = now()`,
        [
          SEED_CLIENT_ID,
          prefs.map((p) => p.userId),
          prefs.map((p) => p.push),
          prefs.map((p) => p.email),
          prefs.map((p) => p.sms),
          prefs.map((p) => p.whatsapp),
          prefs.map((p) => p.quietHoursStart),
          prefs.map((p) => p.quietHoursEnd),
          prefs.map((p) => p.timeZone),
        ],
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error("Seed failed", { cause: error });
    } finally {
      client.release();
    }
    logger.info("Seed finished", { clientId: SEED_CLIENT_ID, users: prefs.length });
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error("Seed failed", describeError(error));
  process.exit(1);
});
