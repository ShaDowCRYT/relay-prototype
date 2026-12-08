// Real poison-row proof: one outbox row that always fails to publish, against real Postgres + Redis,
// using the real outbox store and relay. Run on a freshly reset database:
//   npm run dev:reset && tsx --env-file=.env scripts/proof-poison-row.ts
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { PgNotificationStore } from "../src/db/notifications-repository.js";
import { PgOutboxStore } from "../src/db/outbox-repository.js";
import { createPool } from "../src/db/pool.js";
import { SEED_CLIENT_ID } from "../src/db/seed-data.js";
import { loadOutboxRelayConfig } from "../src/lib/config.js";
import { BullMqDeliveryPublisher, DELIVERY_QUEUE, type DeliveryJob } from "../src/workers/delivery-queue.js";
import { relayOnce } from "../src/workers/outbox-relay.js";

const out = (s: string) => process.stdout.write(`${s}\n`);
const config = loadOutboxRelayConfig();
const pool = createPool(config.DATABASE_URL, 2);
const notifications = new PgNotificationStore(pool);
const outbox = new PgOutboxStore(pool);
const real = new BullMqDeliveryPublisher(config.REDIS_URL);

const ids: string[] = [];
for (const n of [1, 2, 3]) {
  const r = await notifications.accept({ clientId: SEED_CLIENT_ID, userId: `user-000${n}`, idempotencyKey: `poison-${n}`, payload: { title: "t", body: "b" } });
  if (r.kind === "created") ids.push(r.notification.id);
  await sleep(5); // distinct timestamps, so poison-1 is the oldest
}
const [poisonId, secondId] = ids;
if (!poisonId || !secondId) throw new Error("Run npm run dev:reset first: the poison-N keys already exist.");
const publisher = {
  async publish(job: DeliveryJob) {
    if (job.notificationId === poisonId) throw new Error("Job rejected (simulated poison)");
    await real.publish(job);
  },
};

async function show(label: string) {
  const { rows } = await pool.query(
    `SELECT n.idempotency_key AS key, o.status, o.attempts, o.last_error,
            GREATEST(0, round(extract(epoch FROM o.next_attempt_at - now()) * 1000))::int AS due_in_ms, n.status AS notification_status
     FROM outbox o JOIN notifications n ON n.id = o.notification_id ORDER BY n.idempotency_key`);
  out(label);
  for (const r of rows) out(`  ${r.key}: outbox=${r.status} attempts=${r.attempts} due_in_ms=${r.status === "pending" ? r.due_in_ms : "-"} notification=${r.notification_status} last_error=${r.last_error ?? "-"}`);
}

await show("Before: 3 pending rows, poison-1 is the oldest (first in line)");
const options = { limit: 100, maxAttempts: 3 };
for (let poll = 1; poll <= 6; poll++) {
  const result = await relayOnce(outbox, publisher, options);
  out(`poll ${poll}: ${JSON.stringify(result)}`);
  await show(`After poll ${poll}`);
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE status = 'pending'`);
  if (rows[0].n === 0) break;
  const due = await pool.query(`SELECT GREATEST(0, extract(epoch FROM min(next_attempt_at) - now()) * 1000)::int AS ms FROM outbox WHERE status = 'pending'`);
  await sleep(due.rows[0].ms + 50);
}

const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
const queue = new Queue(DELIVERY_QUEUE, { connection });
const job = await queue.getJob(secondId);
out(`Queue: poison job present? ${Boolean(await queue.getJob(poisonId))}. Job for poison-2 present? ${Boolean(job)}`);
out(`Job retention stored on a real job: removeOnComplete=${JSON.stringify(job?.opts.removeOnComplete)} removeOnFail=${JSON.stringify(job?.opts.removeOnFail)}`);
await queue.close(); connection.disconnect(); await real.close(); await pool.end();
