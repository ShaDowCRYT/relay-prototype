// Samples the system every 2 s during a load test and writes CSV (one line per sample).
// Uses its own single database connection and one query per sample, to add almost no load.
//
//   tsx --env-file=.env scripts/load-sampler.ts <out.csv> [--max-seconds 900] [--until-idle]
// --until-idle stops once every notification is final and nothing is pending (after the load).
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { createPool } from "../src/db/pool.js";
import { loadConfig } from "../src/lib/config.js";
import { DELIVERY_QUEUE } from "../src/workers/delivery-queue.js";

const INTERVAL_MS = 2000;
const config = loadConfig();
const [outFile = "samples.csv", ...rest] = process.argv.slice(2);
const maxSeconds = Number(rest[rest.indexOf("--max-seconds") + 1] ?? 900) || 900;
const untilIdle = rest.includes("--until-idle");

const pool = createPool(config.DATABASE_URL, 1);
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1 });
const queue = new Queue(DELIVERY_QUEUE, { connection: redis });

type Row = Record<string, string>;
const SAMPLE_SQL = `
  SELECT (SELECT count(*) FROM notifications) AS accepted,
         (SELECT count(*) FROM notifications WHERE status IN ('accepted', 'queued')) AS notif_open,
         (SELECT count(*) FROM outbox WHERE status = 'pending') AS outbox_pending,
         (SELECT count(*) FILTER (WHERE status = 'pending') FROM deliveries) AS deliv_pending,
         (SELECT count(*) FILTER (WHERE status = 'sent') FROM deliveries) AS deliv_sent,
         (SELECT count(*) FILTER (WHERE status = 'dead') FROM deliveries) AS deliv_dead,
         (SELECT count(*) FILTER (WHERE state = 'active') FROM pg_stat_activity WHERE datname = current_database()) - 1 AS pg_active,
         (SELECT count(*) FILTER (WHERE state LIKE 'idle in transaction%') FROM pg_stat_activity WHERE datname = current_database()) AS pg_idle_in_tx,
         (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS pg_connections,
         (SELECT xact_commit FROM pg_stat_database WHERE datname = current_database()) AS commits,
         (SELECT tup_inserted FROM pg_stat_database WHERE datname = current_database()) AS inserted,
         -- What busy Postgres connections are waiting on right now (e.g. ClientRead = waiting
         -- for the app, WALSync/WALWrite = flushing a commit to disk, Lock = another row lock).
         (SELECT coalesce(string_agg(w || '=' || n, ' ' ORDER BY n DESC), '') FROM (
            SELECT coalesce(wait_event, 'running') AS w, count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
              AND state <> 'idle' GROUP BY 1) x) AS waits`;

async function apiPool(): Promise<{ size?: number; idle?: number; waiting?: number }> {
  try {
    const res = await fetch(`http://localhost:${config.PORT}/health/pool`, { signal: AbortSignal.timeout(1500) });
    return (await res.json()) as { size: number; idle: number; waiting: number };
  } catch {
    return {}; // the API is too busy to answer in time, or stopped
  }
}

const header =
  "t_s,accepted_total,accepted_per_s,outbox_pending,queue_waiting,queue_active,queue_delayed,deliv_pending,deliv_sent,deliv_dead,notif_open,pg_active,pg_idle_in_tx,pg_connections,api_pool_size,api_pool_idle,api_pool_waiting,commits_per_s,rows_inserted_per_s,pg_waits";

async function main() {
  fs.writeFileSync(outFile, `${header}\n`);
  const started = Date.now();
  let prev: { t: number; accepted: number; commits: number; inserted: number } | null = null;
  let idleSamples = 0;

  while ((Date.now() - started) / 1000 < maxSeconds) {
    const t = (Date.now() - started) / 1000;
    const [{ rows }, counts, api] = await Promise.all([
      pool.query<Row>(SAMPLE_SQL),
      queue.getJobCounts("waiting", "active", "delayed", "prioritized").catch(() => ({}) as Record<string, number>),
      apiPool(),
    ]);
    const r = rows[0] ?? {};
    const accepted = Number(r.accepted);
    const commits = Number(r.commits);
    const inserted = Number(r.inserted);
    const dt = prev ? t - prev.t : 1;
    const rate = (now: number, before: number | undefined) => (before === undefined ? "" : ((now - before) / dt).toFixed(0));
    const line = [
      t.toFixed(0),
      accepted,
      rate(accepted, prev?.accepted),
      r.outbox_pending,
      (counts.waiting ?? 0) + (counts.prioritized ?? 0),
      counts.active ?? "",
      counts.delayed ?? "",
      r.deliv_pending,
      r.deliv_sent,
      r.deliv_dead,
      r.notif_open,
      r.pg_active,
      r.pg_idle_in_tx,
      r.pg_connections,
      api.size ?? "",
      api.idle ?? "",
      api.waiting ?? "",
      rate(commits, prev?.commits),
      rate(inserted, prev?.inserted),
      r.waits ?? "",
    ].join(",");
    fs.appendFileSync(outFile, `${line}\n`);
    prev = { t, accepted, commits, inserted };

    const finished = accepted > 0 && Number(r.notif_open) === 0 && Number(r.deliv_pending) === 0 && Number(r.outbox_pending) === 0;
    idleSamples = finished ? idleSamples + 1 : 0;
    if (untilIdle && idleSamples >= 3) break;
    await sleep(Math.max(0, INTERVAL_MS - (Date.now() - started - t * 1000)));
  }
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`sampler error: ${error instanceof Error ? error.message : "unknown"}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await queue.close();
    redis.disconnect();
    await pool.end();
  });
