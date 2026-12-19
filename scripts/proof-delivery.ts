// Phase 3a/3b proof against REAL Postgres, Redis and the running API. Prints counts and PASS/FAIL only.
// Usage (after npm run dev:reset; API, outbox relay and a delivery worker running):
//   tsx --env-file=.env scripts/proof-delivery.ts wait-idle [maxSeconds]
//   tsx --env-file=.env scripts/proof-delivery.ts snapshot
//   tsx --env-file=.env scripts/proof-delivery.ts republish <count>
//   tsx --env-file=.env scripts/proof-delivery.ts check
//   tsx --env-file=.env scripts/proof-delivery.ts provider <fake-push|fake-email|all> <down|up>
//   tsx --env-file=.env scripts/proof-delivery.ts watch <seconds>
//   tsx --env-file=.env scripts/proof-delivery.ts dead-letters <retryCount>
//   tsx --env-file=.env scripts/proof-delivery.ts quiet <userId> <minutes>
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { PROVIDERS } from "../src/adapters/fake-provider.js";
import { setProviderDown } from "../src/adapters/fake-provider-switch.js";
import { createPool } from "../src/db/pool.js";
import { hashApiKey } from "../src/lib/api-key.js";
import { fakeProviderSwitchAllowed, loadConfig, loadDeliveryWorkerConfig, loadNodeEnv, loadSeedConfig } from "../src/lib/config.js";
import { RedisBreakerStore } from "../src/lib/redis-breaker-store.js";
import { DELIVERY_JOB, DELIVERY_QUEUE, JOB_RETENTION, JOB_RETRY } from "../src/workers/delivery-queue.js";

const config = loadConfig();
const { RELAY_DEV_API_KEY } = loadSeedConfig();
const { RETRY_MAX_ATTEMPTS } = loadDeliveryWorkerConfig();
const api = `http://localhost:${config.PORT}`;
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
const num = async (sql: string, params: unknown[] = []) => Number((await one<{ n: string }>(sql, params)).n);

async function withRedis<T>(fn: (redis: Redis, queue: Queue) => Promise<T>): Promise<T> {
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue(DELIVERY_QUEUE, { connection: redis });
  try {
    return await fn(redis, queue);
  } finally {
    await queue.close();
    redis.disconnect();
  }
}

async function waitIdle(maxSeconds: number) {
  const started = Date.now();
  await withRedis(async (_redis, queue) => {
    for (;;) {
      const counts = await queue.getJobCounts("waiting", "active", "delayed", "prioritized");
      const busy = Object.values(counts).reduce((a, b) => a + b, 0);
      const pending = await num("SELECT count(*) AS n FROM deliveries WHERE status = 'pending'");
      const unsent = await num("SELECT count(*) AS n FROM outbox WHERE status = 'pending'");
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
  const d = await one<{ sent: string; dead: string; failed: string; pending: string; pending_claimed: string; sent_not_saved: string }>(
    `SELECT count(*) FILTER (WHERE status = 'sent') AS sent, count(*) FILTER (WHERE status = 'dead') AS dead,
            count(*) FILTER (WHERE status = 'failed') AS failed, count(*) FILTER (WHERE status = 'pending') AS pending,
            count(*) FILTER (WHERE status = 'pending' AND claimed_until > now()) AS pending_claimed,
            count(*) FILTER (WHERE status = 'pending' AND EXISTS (
              SELECT 1 FROM provider_calls c WHERE c.delivery_id = d.id AND c.outcome = 'success')) AS sent_not_saved
     FROM deliveries d`,
  );
  out(`deliveries: sent ${d.sent}, dead ${d.dead}, pending ${d.pending} (live claim held by a worker: ${d.pending_claimed})`);
  out(`provider SENT but worker never saved it (the crash window): ${d.sent_not_saved}`);
}

async function republish(total: number) {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM notifications WHERE status IN ('delivered', 'partially_delivered', 'failed') ORDER BY created_at LIMIT $1",
    [total],
  );
  await withRedis(async (_redis, queue) => {
    // A NEW job id per notification: this is what happens once BullMQ has removed the
    // old job (after 1 day), so the jobId filter cannot help. Only the database can.
    await queue.addBulk(
      rows.map(({ id }) => ({ name: DELIVERY_JOB, data: { notificationId: id }, opts: { jobId: `${id}-again`, ...JOB_RETENTION, ...JOB_RETRY } })),
    );
  });
  out(`Re-published ${rows.length} already-processed notifications with new job ids.`);
}

async function checkAll() {
  const totals = await one<{ notifications: string; deliveries: string; distinct_pairs: string; calls: string }>(
    `SELECT (SELECT count(*) FROM notifications) AS notifications, (SELECT count(*) FROM deliveries) AS deliveries,
            (SELECT count(DISTINCT (notification_id, channel)) FROM deliveries) AS distinct_pairs,
            (SELECT count(*) FROM provider_calls) AS calls`,
  );
  out(`notifications ${totals.notifications}, delivery rows ${totals.deliveries}, provider calls ${totals.calls}`);
  check("no duplicate delivery rows: one per (notification, channel)", totals.deliveries === totals.distinct_pairs, `rows ${totals.deliveries}, distinct ${totals.distinct_pairs}`);

  // What the Strategy should have chosen, from the preferences (proofs run outside quiet hours).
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

  const d = await one<{ pending: string; sent: string; dead: string; failed: string }>(
    `SELECT count(*) FILTER (WHERE status = 'pending') AS pending, count(*) FILTER (WHERE status = 'sent') AS sent,
            count(*) FILTER (WHERE status = 'dead') AS dead, count(*) FILTER (WHERE status = 'failed') AS failed FROM deliveries`,
  );
  out(`deliveries: sent ${d.sent}, dead ${d.dead}, pending ${d.pending}`);
  check("every delivery ended sent or dead; none stuck pending", d.pending === "0" && d.failed === "0", `pending ${d.pending}, other ${d.failed}`);

  const calls = await pool.query<{ outcome: string; n: string }>("SELECT outcome, count(*) AS n FROM provider_calls GROUP BY outcome ORDER BY outcome");
  out(`provider calls by outcome: ${calls.rows.map((r) => `${r.outcome} ${r.n}`).join(", ")}`);

  const per = await one<Record<string, string>>(
    `WITH s AS (
       SELECT d.id, d.status, d.attempts, d.provider_message_id,
              count(c.*) FILTER (WHERE c.outcome = 'success') AS successes,
              count(c.*) FILTER (WHERE c.outcome = 'duplicate') AS duplicates,
              max(c.provider_message_id) FILTER (WHERE c.outcome = 'success') AS success_id,
              (SELECT count(*) FROM dead_letters dl WHERE dl.delivery_id = d.id AND dl.retried_at IS NULL) AS open_letters
       FROM deliveries d LEFT JOIN provider_calls c ON c.delivery_id = d.id
       GROUP BY d.id)
     SELECT coalesce(max(successes), 0) AS max_success,
            count(*) FILTER (WHERE status = 'sent' AND successes <> 1) AS sent_bad,
            count(*) FILTER (WHERE status = 'dead' AND successes <> 0) AS dead_sent,
            count(*) FILTER (WHERE status = 'dead' AND open_letters <> 1) AS dead_no_letter,
            count(*) FILTER (WHERE status <> 'dead' AND open_letters > 0) AS letter_not_dead,
            count(*) FILTER (WHERE status = 'dead' AND attempts <> ${RETRY_MAX_ATTEMPTS}) AS dead_wrong_attempts,
            count(*) FILTER (WHERE status = 'sent' AND provider_message_id IS DISTINCT FROM success_id) AS id_mismatch,
            count(*) FILTER (WHERE duplicates > 0 AND status = 'sent' AND successes = 1) AS dup_ok,
            count(*) FILTER (WHERE duplicates > 0) AS dup_total,
            count(*) FILTER (WHERE status = 'sent' AND attempts > 1) AS sent_after_retry
     FROM s`,
  );
  check("no delivery was ever really sent twice (max successful provider sends per delivery = 1)", Number(per.max_success) <= 1, `max ${per.max_success}`);
  check("every 'sent' delivery has exactly one successful provider send", per.sent_bad === "0", `bad ${per.sent_bad}`);
  check("every 'sent' delivery stores the provider's real message id", per.id_mismatch === "0", `mismatch ${per.id_mismatch}`);
  out(`sent only after one or more retries: ${per.sent_after_retry}`);
  check("every 'dead' delivery has zero successful sends", per.dead_sent === "0", `bad ${per.dead_sent}`);
  check(`every 'dead' delivery used all ${RETRY_MAX_ATTEMPTS} attempts`, per.dead_wrong_attempts === "0", `bad ${per.dead_wrong_attempts}`);
  check("every 'dead' delivery has exactly one open dead letter, and no other row has one", per.dead_no_letter === "0" && per.letter_not_dead === "0", `dead without letter ${per.dead_no_letter}, letter without dead ${per.letter_not_dead}`);
  out(`deliveries the provider answered 'duplicate' (a repeat call was refused): ${per.dup_total}`);
  check("each of those is 'sent' with exactly one real send", per.dup_ok === per.dup_total, `${per.dup_ok} of ${per.dup_total}`);
}

async function provider(target: string, state: string) {
  // Same rule as the worker: the switch is a drill tool, only for development or test.
  const env = loadNodeEnv();
  if (!fakeProviderSwitchAllowed(env)) {
    throw new Error(`The fake provider switch only works with NODE_ENV=development or test (it is ${env}).`);
  }
  const names = target === "all" ? [...PROVIDERS] : [target];
  await withRedis(async (redis) => {
    for (const name of names) await setProviderDown(redis, name, state === "down");
  });
  out(`${names.join(", ")} is now ${state.toUpperCase()}.`);
}

async function watch(seconds: number) {
  await withRedis(async (redis) => {
    const breakers = new RedisBreakerStore(redis);
    const started = Date.now();
    for (;;) {
      const t = Math.round((Date.now() - started) / 1000);
      const calls = await pool.query<{ provider: string; n: string }>("SELECT provider, count(*) AS n FROM provider_calls GROUP BY provider ORDER BY provider");
      const byProvider = Object.fromEntries(calls.rows.map((r) => [r.provider, Number(r.n)]));
      const states = await Promise.all(PROVIDERS.map(async (p) => `${p}=${(await breakers.get(p)).state}`));
      const d = await one<{ sent: string; dead: string; pending: string }>(
        `SELECT count(*) FILTER (WHERE status = 'sent') AS sent, count(*) FILTER (WHERE status = 'dead') AS dead,
                count(*) FILTER (WHERE status = 'pending') AS pending FROM deliveries`,
      );
      out(`t=${String(t).padStart(3)}s  calls push=${byProvider["fake-push"] ?? 0} email=${byProvider["fake-email"] ?? 0}  breakers ${states.join(" ")}  deliveries sent=${d.sent} dead=${d.dead} pending=${d.pending}`);
      if (t >= seconds) return;
      await sleep(3000);
    }
  });
}

async function deadLetters(retryCount: number) {
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  const deadInDb = await num("SELECT count(*) AS n FROM dead_letters WHERE retried_at IS NULL");
  const listRes = await fetch(`${api}/v1/dead-letters?limit=200`, { headers: auth(RELAY_DEV_API_KEY) });
  const list = (await listRes.json()) as { items: Array<{ id: string; deliveryId: string; notificationId: string; retriedAt: string | null }> };
  const open = list.items.filter((i) => i.retriedAt === null);
  check("GET /v1/dead-letters lists the client's dead letters", listRes.status === 200 && open.length === deadInDb, `api ${open.length}, database ${deadInDb}`);

  // A second client (made here, local only; its key lives only in this process).
  const otherKey = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO clients (id, name, api_key_hash) VALUES ('00000000-0000-4000-8000-0000000000b2', 'Proof Client B', $1)
     ON CONFLICT (id) DO UPDATE SET api_key_hash = EXCLUDED.api_key_hash`,
    [hashApiKey(otherKey)],
  );
  const otherList = (await (await fetch(`${api}/v1/dead-letters`, { headers: auth(otherKey) })).json()) as { items: unknown[] };
  check("another client's GET /v1/dead-letters shows none of them", otherList.items.length === 0, `items ${otherList.items.length}`);

  const chosen = open.slice(0, retryCount);
  const first = chosen[0];
  if (!first) {
    check("there is at least one dead letter to retry", false);
    return;
  }
  const other = await fetch(`${api}/v1/dead-letters/${first.id}/retry`, { method: "POST", headers: auth(otherKey) });
  check("another client's POST retry on that id returns 404", other.status === 404, `status ${other.status}`);
  const unknown = await fetch(`${api}/v1/dead-letters/${randomUUID()}/retry`, { method: "POST", headers: auth(RELAY_DEV_API_KEY) });
  check("retry of an unknown id returns 404", unknown.status === 404, `status ${unknown.status}`);

  const statuses = await Promise.all(
    chosen.map(async (c) => (await fetch(`${api}/v1/dead-letters/${c.id}/retry`, { method: "POST", headers: auth(RELAY_DEV_API_KEY) })).status),
  );
  check(`POST retry on ${chosen.length} dead letters returns 202`, statuses.every((s) => s === 202), statuses.join(","));
  const again = await fetch(`${api}/v1/dead-letters/${first.id}/retry`, { method: "POST", headers: auth(RELAY_DEV_API_KEY) });
  check("retrying the same dead letter again returns 409", again.status === 409, `status ${again.status}`);

  await sleep(1500);
  await waitIdle(60);
  const ids = chosen.map((c) => c.deliveryId);
  const after = await one<{ sent: string; retried: string; one_success: string; notif_final: string }>(
    `SELECT count(*) FILTER (WHERE d.status = 'sent') AS sent,
            (SELECT count(*) FROM dead_letters dl WHERE dl.delivery_id = ANY($1::uuid[]) AND dl.retried_at IS NOT NULL) AS retried,
            count(*) FILTER (WHERE (SELECT count(*) FROM provider_calls c WHERE c.delivery_id = d.id AND c.outcome = 'success') = 1) AS one_success,
            count(*) FILTER (WHERE n.status IN ('delivered', 'partially_delivered')) AS notif_final
     FROM deliveries d JOIN notifications n ON n.id = d.notification_id WHERE d.id = ANY($1::uuid[])`,
    [ids],
  );
  check("the retried deliveries are now sent", after.sent === String(ids.length), `${after.sent} of ${ids.length}`);
  check("each has exactly one real send", after.one_success === String(ids.length), `${after.one_success} of ${ids.length}`);
  check("their dead letters are marked retried", after.retried === String(ids.length), `${after.retried} of ${ids.length}`);
  check("their notifications moved to delivered / partially_delivered", after.notif_final === String(ids.length), `${after.notif_final} of ${ids.length}`);
}

async function quiet(userId: string, minutes: number) {
  // Quiet hours from the start of this minute until `minutes` later, in UTC.
  const now = new Date();
  const start = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const end = new Date(start.getTime() + minutes * 60_000);
  const hhmm = (d: Date) => d.toISOString().slice(11, 16);
  await pool.query(
    `UPDATE user_preferences SET push = true, email = true, quiet_hours_start = $2, quiet_hours_end = $3, time_zone = 'UTC'
     WHERE client_id = '00000000-0000-4000-8000-000000000001' AND user_id = $1`,
    [userId, hhmm(start), hhmm(end)],
  );
  out(`${userId}: quiet hours ${hhmm(start)}-${hhmm(end)} UTC (time zone UTC). Now ${now.toISOString().slice(11, 19)} UTC.`);

  const res = await fetch(`${api}/v1/notifications`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${RELAY_DEV_API_KEY}`, "idempotency-key": `quiet-${randomUUID()}` },
    body: JSON.stringify({ userId, title: "Quiet hours proof", body: "Email now, push later" }),
  });
  const { id } = (await res.json()) as { id: string };
  const sentAt = Date.now();
  out(`notification accepted at ${new Date(sentAt).toISOString().slice(11, 19)} UTC`);

  let emailSentAt: number | null = null;
  let pushSentAt: number | null = null;
  let sawDelayed = false;
  let pushRowBeforeEnd = false;
  await withRedis(async (_redis, queue) => {
    while (Date.now() - sentAt < (minutes + 2) * 60_000 && pushSentAt === null) {
      const { rows } = await pool.query<{ channel: string; status: string; updated_at: Date }>(
        "SELECT channel, status, updated_at FROM deliveries WHERE notification_id = $1",
        [id],
      );
      const email = rows.find((r) => r.channel === "email");
      const push = rows.find((r) => r.channel === "push");
      if (email?.status === "sent" && emailSentAt === null) emailSentAt = email.updated_at.getTime();
      if (push && Date.now() < end.getTime()) pushRowBeforeEnd = true;
      if (push?.status === "sent") pushSentAt = push.updated_at.getTime();
      const job = await queue.getJob(id);
      if (job && (await job.getState()) === "delayed") sawDelayed = true;
      await sleep(2000);
    }
  });
  const status = (await one<{ status: string }>("SELECT status FROM notifications WHERE id = $1", [id])).status;
  const t = (ms: number | null) => (ms === null ? "never" : new Date(ms).toISOString().slice(11, 19));
  out(`email sent at ${t(emailSentAt)} UTC, push sent at ${t(pushSentAt)} UTC, quiet hours ended ${hhmm(end)}:00 UTC`);
  check("email was sent right away (within 10 s), during quiet hours", emailSentAt !== null && emailSentAt - sentAt < 10_000);
  check("the job waited in BullMQ's delayed set in real Redis", sawDelayed);
  check("no push delivery existed before quiet hours ended", !pushRowBeforeEnd);
  check("push was sent only after quiet hours ended", pushSentAt !== null && pushSentAt >= end.getTime(), `${t(pushSentAt)} >= ${hhmm(end)}:00`);
  check("push was sent within 15 s of quiet hours ending", pushSentAt !== null && pushSentAt - end.getTime() < 15_000);
  check("notification ended delivered", status === "delivered", status);
}

async function main() {
  const [command, a = "", b = ""] = process.argv.slice(2);
  if (command === "wait-idle") await waitIdle(Number(a || 120));
  else if (command === "snapshot") await snapshot();
  else if (command === "republish") await republish(Number(a));
  else if (command === "check") await checkAll();
  else if (command === "provider") await provider(a, b);
  else if (command === "watch") await watch(Number(a));
  else if (command === "dead-letters") await deadLetters(Number(a || 5));
  else if (command === "quiet") await quiet(a, Number(b || 2));
  else throw new Error("Unknown command");
  if (["check", "dead-letters", "quiet"].includes(command ?? "")) out(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    out(`ERROR: ${error instanceof Error ? error.message : "unknown"}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
