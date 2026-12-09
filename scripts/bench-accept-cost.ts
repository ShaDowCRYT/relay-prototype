// Measures, with NO load, what one accepted notification costs: hashing the API key,
// one database round trip, the key lookup, and the full accept transaction. Used to
// explain load test results with numbers instead of guesses.
//   npm run dev:reset && tsx --env-file=.env scripts/bench-accept-cost.ts
import { randomUUID } from "node:crypto";
import { PgClientStore } from "../src/db/clients-repository.js";
import { PgNotificationStore } from "../src/db/notifications-repository.js";
import { createPool } from "../src/db/pool.js";
import { SEED_CLIENT_ID } from "../src/db/seed-data.js";
import { hashApiKey } from "../src/lib/api-key.js";
import { loadSeedConfig } from "../src/lib/config.js";

const config = loadSeedConfig();
const pool = createPool(config.DATABASE_URL, 1);
const out = (s: string) => process.stdout.write(`${s}\n`);

async function timeIt(label: string, runs: number, fn: () => Promise<unknown> | unknown) {
  await fn(); // warm up
  const started = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) await fn();
  const each = Number(process.hrtime.bigint() - started) / 1e6 / runs;
  out(`${label.padEnd(52)} ${each.toFixed(3)} ms each (${runs} runs)`);
  return each;
}

async function main() {
  const hash = hashApiKey(config.RELAY_DEV_API_KEY);
  const clients = new PgClientStore(pool);
  const notifications = new PgNotificationStore(pool);
  await timeIt("hash the API key (SHA-256)", 10_000, () => hashApiKey(config.RELAY_DEV_API_KEY));
  const rtt = await timeIt("one database round trip (SELECT 1)", 500, () => pool.query("SELECT 1"));
  await timeIt("API key lookup (1 SELECT by unique index)", 500, () => clients.findByApiKeyHash(hash));
  const tx = await timeIt("accept transaction (BEGIN, 2 INSERTs, COMMIT)", 300, () =>
    notifications.accept({ clientId: SEED_CLIENT_ID, userId: "user-0001", idempotencyKey: `bench-${randomUUID()}`, payload: { title: "t", body: "b" } }),
  );
  out(`=> one request holds a pool connection for about ${(tx + rtt).toFixed(1)} ms (lookup + transaction)`);
  for (const size of [10, 20, 40]) out(`=> upper limit with a pool of ${size}: about ${Math.round((size * 1000) / (tx + rtt))} requests/s (if nothing else is slower)`);
  await pool.query("DELETE FROM outbox WHERE notification_id IN (SELECT id FROM notifications WHERE idempotency_key LIKE 'bench-%')");
  await pool.query("DELETE FROM notifications WHERE idempotency_key LIKE 'bench-%'");
}

main().finally(() => pool.end());
