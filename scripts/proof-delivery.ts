// Phase 3a proof against REAL Postgres and Redis. Prints counts and PASS/FAIL only.
// Usage (after npm run dev:reset, notifications accepted, outbox relay running):
//   tsx --env-file=.env scripts/proof-delivery.ts wait-idle [maxSeconds]
//   tsx --env-file=.env scripts/proof-delivery.ts snapshot
//   tsx --env-file=.env scripts/proof-delivery.ts republish <count>
//   tsx --env-file=.env scripts/proof-delivery.ts check
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { createPool } from "../src/db/pool.js";
import { loadOutboxRelayConfig } from "../src/lib/config.js";
import { DELIVERY_JOB, DELIVERY_QUEUE, JOB_RETENTION } from "../src/workers/delivery-queue.js";

const config = loadOutboxRelayConfig();
const pool = createPool(config.DATABASE_URL, 2);
let failures = 0;

const out = (line: string) => process.stdout.write(`${line}\n`);
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

async function one<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await pool.query<T>(sql, params);
  const row = rows[0];
  if (!row) throw new Error("query returned no row");
  return row;
}

async function withQueue<T>(fn: (queue: Queue) => Promise<T>): Promise<T> {
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue(DELIVERY_QUEUE, { connection });
  try {
    return await fn(queue);
  } finally {
    await queue.close();
    connection.disconnect();
  }
}

async function waitIdle(maxSeconds: number) {
  const started = Date.now();
  await withQueue(async (queue) => {
    for (;;) {
      const counts = await queue.getJobCounts("waiting", "active", "delayed", "prioritized");
      const busy = Object.values(counts).reduce((a, b) => a + b, 0);
      const pending = Number((await one<{ n: string }>("SELECT count(*) AS n FROM deliveries WHERE status = 'pending'")).n);
      const unsent = Number((await one<{ n: string }>("SELECT count(*) AS n FROM outbox WHERE status = 'pending'")).n);
      if (busy === 0 && pending === 0 && unsent === 0) {
        out(`Queue idle after ${Math.round((Date.now() - started) / 1000)} s.`);
        return;
      }
      if (Date.now() - started > maxSeconds * 1000) {
        out(`Still busy after ${maxSeconds} s: ${JSON.stringify(counts)}, deliveries pending ${pending}, outbox pending ${unsent}`);
        return;
      }
      await sleep(1000);
    }
  });
}

async function snapshot() {
  const d = await one<{ sent: string; failed: string; pending: string; pending_claimed: string; sent_not_saved: string }>(
    `SELECT count(*) FILTER (WHERE status = 'sent') AS sent,
            count(*) FILTER (WHERE status = 'failed') AS failed,
            count(*) FILTER (WHERE status = 'pending') AS pending,
            count(*) FILTER (WHERE status = 'pending' AND claimed_until IS NOT NULL) AS pending_claimed,
            count(*) FILTER (WHERE status = 'pending' AND EXISTS (
              SELECT 1 FROM provider_calls c WHERE c.delivery_id = d.id AND c.outcome = 'success')) AS sent_not_saved
     FROM deliveries d`,
  );
  out(`deliveries: sent ${d.sent}, failed ${d.failed}, pending ${d.pending} (claimed by a worker: ${d.pending_claimed})`);
  out(`provider SENT but worker never saved it (the crash window): ${d.sent_not_saved}`);
}

async function republish(total: number) {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM notifications WHERE status IN ('delivered', 'partially_delivered', 'failed') ORDER BY created_at LIMIT $1",
    [total],
  );
  await withQueue(async (queue) => {
    // A NEW job id per notification: this is what happens once BullMQ has removed the
    // old job (after 1 day), so the jobId filter cannot help. Only the database can.
    await queue.addBulk(
      rows.map(({ id }) => ({ name: DELIVERY_JOB, data: { notificationId: id }, opts: { jobId: `${id}-again`, ...JOB_RETENTION } })),
    );
  });
  out(`Re-published ${rows.length} already-processed notifications with new job ids.`);
}

async function checkAll() {
  const totals = await one<{ notifications: string; deliveries: string; distinct_pairs: string; calls: string }>(
    `SELECT (SELECT count(*) FROM notifications) AS notifications,
            (SELECT count(*) FROM deliveries) AS deliveries,
            (SELECT count(DISTINCT (notification_id, channel)) FROM deliveries) AS distinct_pairs,
            (SELECT count(*) FROM provider_calls) AS calls`,
  );
  out(`notifications ${totals.notifications}, delivery rows ${totals.deliveries}, provider calls ${totals.calls}`);
  check("no duplicate delivery rows: one per (notification, channel)", totals.deliveries === totals.distinct_pairs, `rows ${totals.deliveries}, distinct ${totals.distinct_pairs}`);

  // What the Strategy should have chosen, from the preferences (the proof runs outside quiet hours).
  const expected = await one<{ rows: string; no_channel_users: string }>(
    `SELECT coalesce(sum((coalesce(p.push, true))::int + (coalesce(p.email, true))::int), 0) AS rows,
            count(*) FILTER (WHERE p.push = false AND p.email = false) AS no_channel_users
     FROM notifications n LEFT JOIN user_preferences p ON p.client_id = n.client_id AND p.user_id = n.user_id`,
  );
  check("delivery rows match the channels each user's preferences allow", expected.rows === totals.deliveries, `expected ${expected.rows}`);

  const statuses = await pool.query<{ status: string; n: string }>("SELECT status, count(*) AS n FROM notifications GROUP BY status ORDER BY status");
  out(`notification statuses: ${statuses.rows.map((r) => `${r.status} ${r.n}`).join(", ")}`);
  const unfinished = statuses.rows.filter((r) => r.status === "accepted" || r.status === "queued").reduce((a, r) => a + Number(r.n), 0);
  check("every notification reached a final status", unfinished === 0, `unfinished ${unfinished}`);
  const noChannels = statuses.rows.find((r) => r.status === "no_channels")?.n ?? "0";
  check("users with every channel off got no_channels and no deliveries", noChannels === expected.no_channel_users, `no_channels ${noChannels}, expected ${expected.no_channel_users}`);

  const d = await one<{ pending: string; sent: string; failed: string }>(
    `SELECT count(*) FILTER (WHERE status = 'pending') AS pending, count(*) FILTER (WHERE status = 'sent') AS sent,
            count(*) FILTER (WHERE status = 'failed') AS failed FROM deliveries`,
  );
  out(`deliveries: sent ${d.sent}, failed ${d.failed}, pending ${d.pending}`);
  check("no delivery stuck in pending", d.pending === "0");

  const calls = await pool.query<{ outcome: string; n: string }>("SELECT outcome, count(*) AS n FROM provider_calls GROUP BY outcome ORDER BY outcome");
  out(`provider calls by outcome: ${calls.rows.map((r) => `${r.outcome} ${r.n}`).join(", ")}`);

  const perDelivery = await one<{ max_success: string; sent_bad: string; failed_bad: string; id_mismatch: string; dup_ok: string; dup_total: string }>(
    `WITH s AS (
       SELECT d.id, d.status, d.provider_message_id,
              count(c.*) FILTER (WHERE c.outcome = 'success') AS successes,
              count(c.*) FILTER (WHERE c.outcome = 'duplicate') AS duplicates,
              max(c.provider_message_id) FILTER (WHERE c.outcome = 'success') AS success_id
       FROM deliveries d LEFT JOIN provider_calls c ON c.delivery_id = d.id
       GROUP BY d.id)
     SELECT coalesce(max(successes), 0) AS max_success,
            count(*) FILTER (WHERE status = 'sent' AND successes <> 1) AS sent_bad,
            count(*) FILTER (WHERE status = 'failed' AND successes <> 0) AS failed_bad,
            count(*) FILTER (WHERE status = 'sent' AND provider_message_id IS DISTINCT FROM success_id) AS id_mismatch,
            count(*) FILTER (WHERE duplicates > 0 AND status = 'sent' AND successes = 1) AS dup_ok,
            count(*) FILTER (WHERE duplicates > 0) AS dup_total
     FROM s`,
  );
  check("no delivery was ever really sent twice (max successful provider sends per delivery = 1)", perDelivery.max_success === "1" || perDelivery.max_success === "0", `max ${perDelivery.max_success}`);
  check("every 'sent' delivery has exactly one successful provider send", perDelivery.sent_bad === "0", `bad ${perDelivery.sent_bad}`);
  check("every 'failed' delivery has zero successful provider sends", perDelivery.failed_bad === "0", `bad ${perDelivery.failed_bad}`);
  check("every 'sent' delivery stores the provider's real message id", perDelivery.id_mismatch === "0", `mismatch ${perDelivery.id_mismatch}`);
  out(`deliveries the provider answered 'duplicate' (a repeat call was refused): ${perDelivery.dup_total}`);
  check("each of those is 'sent' with exactly one real send", perDelivery.dup_ok === perDelivery.dup_total, `${perDelivery.dup_ok} of ${perDelivery.dup_total}`);
}

async function main() {
  const [command, arg = ""] = process.argv.slice(2);
  if (command === "wait-idle") await waitIdle(Number(arg || 120));
  else if (command === "snapshot") await snapshot();
  else if (command === "republish") await republish(Number(arg));
  else if (command === "check") {
    await checkAll();
    out(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
  } else throw new Error("Unknown command");
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    out(`ERROR: ${error instanceof Error ? error.message : "unknown"}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
