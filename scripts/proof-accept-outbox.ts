// Phase 2 proof against the REAL API, Postgres, and Redis. Prints counts and PASS/FAIL only.
// Needs the API running (npm run dev). Usage:
//   tsx --env-file=.env scripts/proof-accept-outbox.ts reset-queue
//   tsx --env-file=.env scripts/proof-accept-outbox.ts accept <runId>
//   tsx --env-file=.env scripts/proof-accept-outbox.ts bulk <runId> <count>
//   tsx --env-file=.env scripts/proof-accept-outbox.ts check <runId>
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { createPool } from "../src/db/pool.js";
import { loadConfig, loadSeedConfig } from "../src/lib/config.js";
import { DELIVERY_QUEUE } from "../src/workers/delivery-queue.js";

const config = loadConfig();
const { RELAY_DEV_API_KEY } = loadSeedConfig();
const api = `http://localhost:${config.PORT}/v1/notifications`;
const pool = createPool(config.DATABASE_URL, 4);
let failures = 0;

function out(line: string) {
  process.stdout.write(`${line}\n`);
}

function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

async function send(key: string, userId: string, body = "Proof message", apiKey = RELAY_DEV_API_KEY) {
  const res = await fetch(api, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: JSON.stringify({ userId, title: "Proof", body }),
  });
  const json = (await res.json()) as { id?: string };
  return { status: res.status, id: json.id, replayed: res.headers.get("idempotent-replayed") === "true" };
}

async function count(sql: string, params: unknown[]): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
}

async function inBatches<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

function withQueue<T>(fn: (queue: Queue) => Promise<T>): Promise<T> {
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue(DELIVERY_QUEUE, { connection });
  return fn(queue).finally(async () => {
    await queue.close();
    connection.disconnect();
  });
}

async function accept(runId: string) {
  out(`== Accept checks, run ${runId}`);
  const first = await send(`${runId}-same`, "user-0001");
  const second = await send(`${runId}-same`, "user-0001");
  check("first request returns 202", first.status === 202, `status ${first.status}`);
  check("repeat with same key returns the same id", first.id === second.id && second.status === 202);
  check("repeat is marked Idempotent-Replayed", second.replayed && !first.replayed);

  const racing = await Promise.all(Array.from({ length: 20 }, () => send(`${runId}-race`, "user-0002")));
  const raceIds = new Set(racing.map((r) => r.id));
  check("20 racing requests with one key all get 202", racing.every((r) => r.status === 202));
  check("20 racing requests with one key get ONE id", raceIds.size === 1, `distinct ids ${raceIds.size}`);

  const mismatch = await send(`${runId}-same`, "user-0001", "Different body");
  check("same key with a different body returns 422", mismatch.status === 422, `status ${mismatch.status}`);
  check("wrong API key returns 401", (await send(`${runId}-x`, "user-0001", "x", "w".repeat(40))).status === 401);
  check("missing Idempotency-Key returns 400", (await send("", "user-0001")).status === 400);

  for (const suffix of ["same", "race"]) {
    const key = `${runId}-${suffix}`;
    const n = await count("SELECT count(*) AS n FROM notifications WHERE idempotency_key = $1", [key]);
    const o = await count(
      `SELECT count(*) AS n FROM outbox o JOIN notifications n ON n.id = o.notification_id
       WHERE n.idempotency_key = $1`,
      [key],
    );
    check(`database: key "${suffix}" has 1 notification and 1 outbox row`, n === 1 && o === 1, `notifications ${n}, outbox ${o}`);
  }
}

async function bulk(runId: string, total: number) {
  out(`== Bulk accept, run ${runId}, ${total} notifications`);
  const keys = Array.from({ length: total }, (_, i) => `${runId}-bulk-${i + 1}`);
  const statuses = new Map<number, number>();
  await inBatches(keys, 25, async (key) => {
    const { status } = await send(key, `user-${String((Number(key.split("-").pop()) % 1000) + 1).padStart(4, "0")}`);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  });
  check(`all ${total} requests returned 202`, statuses.get(202) === total, JSON.stringify(Object.fromEntries(statuses)));
  await report(runId);
}

async function report(runId: string) {
  const like = `${runId}-%`;
  const notifications = await count("SELECT count(*) AS n FROM notifications WHERE idempotency_key LIKE $1", [like]);
  const outbox = await count(
    `SELECT count(*) AS n FROM outbox o JOIN notifications n ON n.id = o.notification_id WHERE n.idempotency_key LIKE $1`,
    [like],
  );
  const pending = await count(
    `SELECT count(*) AS n FROM outbox o JOIN notifications n ON n.id = o.notification_id
     WHERE n.idempotency_key LIKE $1 AND o.status = 'pending'`,
    [like],
  );
  out(`counts: notifications ${notifications}, outbox ${outbox}, outbox pending ${pending}, published ${outbox - pending}`);
  check("every notification has exactly one outbox row", notifications === outbox);
  return { notifications, pending };
}

async function checkRun(runId: string) {
  out(`== Relay check, run ${runId}`);
  const { notifications, pending } = await report(runId);
  check("no outbox row left pending", pending === 0);

  const queued = await count(
    "SELECT count(*) AS n FROM notifications WHERE idempotency_key LIKE $1 AND status = 'queued'",
    [`${runId}-%`],
  );
  check("every notification moved to status queued", queued === notifications, `queued ${queued}`);

  const { rows } = await pool.query<{ id: string }>("SELECT id FROM notifications WHERE idempotency_key LIKE $1", [
    `${runId}-%`,
  ]);
  const found = await withQueue(async (queue) => {
    let hits = 0;
    await inBatches(rows, 100, async ({ id }) => {
      if (await queue.getJob(id)) hits += 1;
    });
    return hits;
  });
  check("every notification has exactly one job in the queue (jobId = notification id)", found === rows.length, `jobs ${found} of ${rows.length}`);
}

async function main() {
  const [command, runId = "", total = "0"] = process.argv.slice(2);
  if (command === "reset-queue") {
    const before = await withQueue(async (queue) => {
      const n = await queue.count();
      await queue.obliterate({ force: true });
      return n;
    });
    out(`Cleared local delivery queue (${before} waiting jobs removed).`);
  } else if (command === "accept") await accept(runId);
  else if (command === "bulk") await bulk(runId, Number(total));
  else if (command === "check") await checkRun(runId);
  else if (command === "report") await report(runId);
  else if (command === "queue-count") {
    const expected = Number(runId);
    const jobs = await withQueue((queue) => queue.count());
    check("delivery queue holds exactly one job per notification (no extra duplicates)", jobs === expected, `jobs ${jobs}, expected ${expected}`);
  }
  else throw new Error("Unknown command");
  out(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    out(`ERROR: ${error instanceof Error ? error.message : "unknown"}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
