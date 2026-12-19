// Phase 5b failure drills against the REAL system (API, outbox relay, 2 delivery workers),
// started here as child processes. Each drill: steady load (~100 requests/s, below the
// laptop's ceiling), one fault on a timer, a 5-second timeline, a "client" that retries
// failed requests with the SAME Idempotency-Key, then the no-duplicates database checks.
//
// Usage (start from an empty database: npm run dev:reset; stop any API/workers first):
//   tsx --env-file=.env scripts/drills.ts <a|b|c|d|e> [--append]
//   a = kill a delivery worker mid-run      b = FAKE_FAIL_RATE=0.5
//   c = stop Redis for 60 s                 d = both providers down for 5 minutes
//   e = stop Postgres for 30 s
// Output: printed and saved to docs/proofs/phase-5b-failure-drills.txt (--append adds a drill).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { PROVIDERS } from "../src/adapters/fake-provider.js";
import { setProviderDown } from "../src/adapters/fake-provider-switch.js";
import { createPool } from "../src/db/pool.js";
import { SEED_CLIENT_ID } from "../src/db/seed-data.js";
import { fakeProviderSwitchAllowed, loadConfig, loadNodeEnv, loadSeedConfig } from "../src/lib/config.js";
import { RedisBreakerStore } from "../src/lib/redis-breaker-store.js";
import { DELIVERY_QUEUE } from "../src/workers/delivery-queue.js";
import { runNoDuplicateChecks } from "./lib/no-duplicate-checks.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_FILE = path.join(ROOT, "docs", "proofs", "phase-5b-failure-drills.txt");
const RATE = 100; // requests per second
const FINISH_TIMEOUT_MS = 20 * 60_000;

const drill = process.argv[2] ?? "";
const append = process.argv.includes("--append");
const config = loadConfig();
const { RELAY_DEV_API_KEY } = loadSeedConfig();
const api = `http://localhost:${config.PORT}`;
const pool = createPool(config.DATABASE_URL, 2);
// Answers at once while Redis is down (so the timeline never hangs).
const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
redis.on("error", () => undefined);
const queue = new Queue(DELIVERY_QUEUE, { connection: redis });
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), `relay-drill-${drill}-`));
const lines: string[] = [];
let failures = 0;
const started = Date.now();
const t = () => Math.round((Date.now() - started) / 1000);
const out = (line: string) => {
  lines.push(line);
  process.stdout.write(`${line}\n`);
};
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures += 1;
  out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const event = (text: string) => out(`t=${String(t()).padStart(3)}s  ${text}`);

// ---- processes ---------------------------------------------------------------------

type Proc = { name: string; child: ChildProcess; log: string };
const procs: Proc[] = [];
function start(name: string, entry: string, env: Record<string, string> = {}): Proc {
  const log = path.join(logDir, `${name}.log`);
  const fd = fs.openSync(log, "a");
  const child = spawn(process.execPath, ["--env-file=.env", "--import", "tsx", entry], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  const proc = { name, child, log };
  procs.push(proc);
  return proc;
}
async function waitForLog(proc: Proc, text: string, timeoutMs = 60_000) {
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    if (fs.existsSync(proc.log) && fs.readFileSync(proc.log, "utf8").includes(text)) return;
    await sleep(200);
  }
  throw new Error(`${proc.name} did not log "${text}"`);
}
const alive = (proc: Proc) => proc.child.exitCode === null && proc.child.signalCode === null;
const logText = (proc: Proc) => (fs.existsSync(proc.log) ? fs.readFileSync(proc.log, "utf8") : "");
const countLog = (proc: Proc, text: string) => logText(proc).split("\n").filter((l) => l.includes(text)).length;
function docker(...args: string[]) {
  const result = spawnSync("docker", ["compose", ...args], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker compose ${args.join(" ")} failed`);
}
async function waitHealthy(service: "postgres" | "redis") {
  for (let i = 0; i < 60; i++) {
    const probe = service === "postgres" ? ["exec", "-T", "postgres", "pg_isready", "-q"] : ["exec", "-T", "redis", "redis-cli", "ping"];
    if (spawnSync("docker", ["compose", ...probe], { cwd: ROOT }).status === 0) return;
    await sleep(1000);
  }
  throw new Error(`${service} did not come back`);
}

// ---- load and client retry ---------------------------------------------------------

type Tally = Map<string, number>;
const total: Tally = new Map();
let window: Tally = new Map();
const failedKeys = new Set<string>();
const okKeys = new Set<string>();
let sentRequests = 0;
const bump = (tally: Tally, key: string) => tally.set(key, (tally.get(key) ?? 0) + 1);
const show = (tally: Tally) => [...tally.entries()].sort().map(([k, v]) => `${k}:${v}`).join(" ") || "-";

async function send(key: string, userId: string): Promise<string> {
  try {
    const res = await fetch(`${api}/v1/notifications`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${RELAY_DEV_API_KEY}`, "idempotency-key": key },
      body: JSON.stringify({ userId, title: `Drill ${drill}`, body: `Message ${key}` }),
      signal: AbortSignal.timeout(10_000),
    });
    await res.arrayBuffer();
    return String(res.status);
  } catch (error) {
    return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "conn_error";
  }
}

async function runLoad(seconds: number, users: string[]) {
  const inflight: Promise<void>[] = [];
  const begin = Date.now();
  for (let n = 1; Date.now() - begin < seconds * 1000; n++) {
    const key = `drill-${drill}-${n}`;
    const user = users[n % users.length] ?? "user-0001";
    sentRequests += 1;
    inflight.push(
      send(key, user).then((status) => {
        bump(total, status);
        bump(window, status);
        if (status === "202") okKeys.add(key);
        else failedKeys.add(key);
      }),
    );
    const due = begin + (n * 1000) / RATE;
    if (due > Date.now()) await sleep(due - Date.now());
  }
  await Promise.all(inflight);
}

/** What a real client does after a 503 or a timeout: retry with the same key. */
async function clientRetries() {
  const keys = [...failedKeys].filter((k) => !okKeys.has(k));
  const outcome: Tally = new Map();
  for (const key of keys) {
    for (let attempt = 1; attempt <= 5; attempt++) {
      const status = await send(key, "user-0001");
      if (status === "202" || status === "422") {
        bump(outcome, status);
        if (status === "202") okKeys.add(key);
        break;
      }
      if (attempt === 5) bump(outcome, `gave_up_${status}`);
      await sleep(1000);
    }
  }
  return { tried: keys.length, outcome };
}

// ---- timeline ----------------------------------------------------------------------

async function snapshot(): Promise<string> {
  let db = "db: DOWN";
  try {
    const { rows } = await pool.query<Record<string, string>>(
      `SELECT (SELECT count(*) FROM notifications) AS acc,
              (SELECT count(*) FROM outbox WHERE status = 'pending') AS outbox,
              (SELECT count(*) FILTER (WHERE status = 'pending') FROM deliveries) AS pend,
              (SELECT count(*) FILTER (WHERE status = 'sent') FROM deliveries) AS sent,
              (SELECT count(*) FILTER (WHERE status = 'dead') FROM deliveries) AS dead,
              (SELECT count(*) FROM provider_calls) AS calls`,
    );
    const r = rows[0] ?? {};
    db = `accepted ${r.acc} outbox_pending ${r.outbox} deliveries pend ${r.pend} sent ${r.sent} dead ${r.dead} provider_calls ${r.calls}`;
  } catch {
    // the database is the thing that is down in drill (e)
  }
  let q = "queue: DOWN";
  let breakers = "";
  try {
    const c = await queue.getJobCounts("waiting", "active", "delayed");
    q = `queue wait ${c.waiting} active ${c.active} delayed ${c.delayed}`;
    const store = new RedisBreakerStore(redis);
    breakers = ` breakers ${(await Promise.all(PROVIDERS.map(async (p) => `${p.replace("fake-", "")}=${(await store.get(p)).state}`))).join(",")}`;
  } catch {
    // Redis is the thing that is down in drill (c)
  }
  let health: string;
  try {
    health = String((await fetch(`${api}/health`, { signal: AbortSignal.timeout(4000) })).status);
  } catch {
    health = "no_answer";
  }
  const api202 = `api ${show(window)}`;
  window = new Map();
  return `${api202} | /health ${health} | ${db} | ${q}${breakers}`;
}

async function timeline(untilMs: number, stopEarly?: () => Promise<boolean>) {
  while (Date.now() < untilMs) {
    event(await snapshot());
    if (stopEarly && (await stopEarly())) return;
    await sleep(5000);
  }
}

async function finished(): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM notifications WHERE status IN ('accepted', 'queued'))
            + (SELECT count(*) FROM deliveries WHERE status = 'pending')
            + (SELECT count(*) FROM outbox WHERE status = 'pending') AS n`,
    );
    return Number(rows[0]?.n) === 0;
  } catch {
    return false;
  }
}

// ---- the drills --------------------------------------------------------------------

const TITLES: Record<string, string> = {
  a: "(a) Kill a delivery worker mid-run",
  b: "(b) FAKE_FAIL_RATE=0.5 under the same load",
  c: "(c) Stop Redis for 60 seconds, then start it again",
  d: "(d) Both providers fully down for 5 real minutes",
  e: "(e) Stop Postgres for 30 seconds during load",
};

async function main() {
  if (!TITLES[drill]) throw new Error("Usage: drills.ts <a|b|c|d|e> [--append]");
  if (drill === "d" && !fakeProviderSwitchAllowed(loadNodeEnv())) throw new Error("Drill d needs NODE_ENV=development or test.");
  if ((await pool.query<{ n: string }>("SELECT count(*) AS n FROM notifications")).rows[0]?.n !== "0") {
    throw new Error("Database is not empty. Run npm run dev:reset first.");
  }
  if (await fetch(`${api}/health`).then(() => true, () => false)) throw new Error("Something already answers on the API port.");

  const failRate = drill === "b" ? "0.5" : "0.3";
  const workerEnv = { FAKE_FAIL_RATE: failRate, DELIVERY_CONCURRENCY: "20", NODE_ENV: "development" };
  out(`=== Drill ${TITLES[drill]} (started ${new Date().toISOString().slice(0, 19)}Z) ===`);
  out(`Real API (pool 10), outbox relay, 2 delivery workers (20 jobs each, FAKE_FAIL_RATE=${failRate}); load ${RATE} requests/s, a new Idempotency-Key each.`);

  const { rows: users } = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM user_preferences WHERE client_id = $1 AND quiet_hours_start IS NULL ORDER BY user_id",
    [SEED_CLIENT_ID],
  );
  const apiProc = start("api", "src/index.ts");
  await waitForLog(apiProc, "Relay API listening");
  const relay = start("relay", "src/workers/run-outbox-relay.ts");
  await waitForLog(relay, "Outbox relay started");
  let workerA = start("worker-a", "src/workers/run-delivery-worker.ts", workerEnv);
  const workerB = start("worker-b", "src/workers/run-delivery-worker.ts", workerEnv);
  await Promise.all([waitForLog(workerA, "Recovery run"), waitForLog(workerB, "Recovery run")]);
  event("started API, outbox relay, worker A, worker B");

  const loadSeconds = { a: 60, b: 60, c: 120, d: 60, e: 90 }[drill] ?? 60;
  const load = runLoad(loadSeconds, users.map((u) => u.user_id));
  const at = (seconds: number) => started + seconds * 1000;

  let faultEnd = 0;
  if (drill === "a") {
    await timeline(at(25));
    workerA.child.kill("SIGKILL");
    event("FORCE-KILLED worker A");
    await timeline(at(30));
    workerA = start("worker-a-restarted", "src/workers/run-delivery-worker.ts", workerEnv);
    await waitForLog(workerA, "Recovery run");
    event("restarted worker A");
    faultEnd = Date.now();
  } else if (drill === "c") {
    await timeline(at(20));
    docker("stop", "redis");
    event("REDIS STOPPED");
    await timeline(at(80));
    docker("start", "redis");
    await waitHealthy("redis");
    event("REDIS STARTED (healthy)");
    faultEnd = Date.now();
  } else if (drill === "d") {
    await timeline(at(15));
    for (const p of PROVIDERS) await setProviderDown(redis, p, true);
    event("BOTH PROVIDERS SWITCHED DOWN (5 minutes)");
    await timeline(at(315));
    for (const p of PROVIDERS) await setProviderDown(redis, p, false);
    event("BOTH PROVIDERS SWITCHED UP");
    faultEnd = Date.now();
  } else if (drill === "e") {
    await timeline(at(30));
    docker("stop", "postgres");
    event("POSTGRES STOPPED");
    await timeline(at(60));
    docker("start", "postgres");
    await waitHealthy("postgres");
    event("POSTGRES STARTED (healthy)");
    faultEnd = Date.now();
  }

  // Keep the 5-second timeline going until the load has finished.
  let loadDone = false;
  void load.then(() => {
    loadDone = true;
  });
  while (!loadDone) {
    event(await snapshot());
    for (let i = 0; i < 50 && !loadDone; i++) await sleep(100);
  }
  const loadEnded = Date.now();
  event(`load finished: ${sentRequests} requests sent; answers ${show(total)}`);
  const retries = await clientRetries();
  event(`client retried ${retries.tried} failed requests with the same Idempotency-Key: ${show(retries.outcome)}`);

  await timeline(Date.now() + FINISH_TIMEOUT_MS, finished);
  const done = await finished();
  const finishedAt = Date.now();
  event(done ? "everything finished" : "NOT finished within the time limit");
  out(`time to finish: ${Math.round((finishedAt - loadEnded) / 1000)} s after the load ended${faultEnd ? `, ${Math.round((finishedAt - faultEnd) / 1000)} s after the fault ended` : ""}`);
  await sleep(3000);

  out("--- process health ---");
  for (const p of procs) out(`${p.name}: ${alive(p) ? "running" : `exited (code ${p.child.exitCode ?? p.child.signalCode})`}`);
  check("the API process never crashed", alive(apiProc));

  out("--- log evidence ---");
  const workers = procs.filter((p) => p.name.startsWith("worker"));
  const sum = (text: string) => workers.reduce((a, w) => a + countLog(w, text), 0);
  out(`workers: breaker refused because Redis state unreadable ("Circuit breaker state unavailable, not calling the provider"): ${sum("Circuit breaker state unavailable")}`);
  out(`workers: breaker result not recorded ("store unavailable"): ${sum("Circuit breaker result not recorded")}`);
  out(`workers: BullMQ/Redis connection errors ("Delivery worker error"): ${sum("Delivery worker error")}`);
  out(`workers: job errors that BullMQ will retry ("Delivery job error"): ${sum("Delivery job error")}`);
  out(`workers: deferred while a breaker was open ("breaker_open" outcomes): ${workers.reduce((a, w) => a + (logText(w).match(/"breaker_open"/g)?.length ?? 0), 0)}`);
  out(`workers: retries scheduled ("will retry"): ${sum("will retry")}; dead after final attempt: ${sum("Delivery dead after final attempt")}`);
  out(`relay: publish failures ("Outbox publish failed, will retry"): ${countLog(relay, "Outbox publish failed")}; poll failures: ${countLog(relay, "Outbox relay poll failed")}`);
  out(`api: 503 database_unavailable logged: ${countLog(apiProc, '"message":"Database unavailable"')}; idle connections dropped (no crash): ${countLog(apiProc, "Database connection lost")}`);
  const sample = (proc: Proc, text: string) => {
    const line = logText(proc).split("\n").find((l) => l.includes(text));
    if (line) out(`  sample ${proc.name}: ${line.slice(0, 260)}`);
  };
  for (const w of workers) sample(w, "Circuit breaker state unavailable");
  for (const w of workers) sample(w, "Delivery worker error");
  for (const w of workers) sample(w, "Delivery job error");
  sample(relay, "Outbox publish failed");
  sample(apiProc, '"message":"Database unavailable"');
  sample(apiProc, "Database connection lost");

  if (drill === "b" || drill === "d") {
    const { rows } = await pool.query<{ reason: string; attempts: number; n: string }>(
      `SELECT left(d.last_error, 70) AS reason, d.attempts, count(*) AS n FROM deliveries d
       WHERE d.status = 'dead' GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 5`,
    );
    out(`dead deliveries by last error and attempts: ${rows.map((r) => `${r.n} x [${r.reason}] after ${r.attempts} attempts`).join("; ") || "none"}`);
    const retried = (await pool.query<{ n: string }>("SELECT count(*) AS n FROM deliveries WHERE status = 'sent' AND attempts > 1")).rows[0]?.n;
    out(`deliveries sent only after 1 or more retries: ${retried}; dead letters: ${(await pool.query<{ n: string }>("SELECT count(*) AS n FROM dead_letters")).rows[0]?.n}`);
  }

  out("--- checks (database only) ---");
  out(`client view: ${sentRequests} keys sent, ${okKeys.size} confirmed with 202 (first try or retry)`);
  await runNoDuplicateChecks(pool, `drill-${drill}-%`, { out, check });
  check("every key the client got a 202 for has its notification", (await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM notifications WHERE idempotency_key = ANY($1::text[])", [[...okKeys]],
  )).rows[0]?.n === String(okKeys.size), `confirmed ${okKeys.size}`);
  check("everything finished", done);
  out(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
  out(`(process logs for this drill: ${path.basename(logDir)} in the system temp folder)`);

  const text = `${lines.join("\n")}\n`;
  if (append && fs.existsSync(OUT_FILE)) fs.appendFileSync(OUT_FILE, `\n${text}`);
  else fs.writeFileSync(OUT_FILE, text);
  if (failures > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    out(`ERROR: ${error instanceof Error ? error.message : "unknown"}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const p of procs) p.child.kill("SIGKILL");
    if (drill === "d") for (const p of PROVIDERS) await setProviderDown(redis, p, false).catch(() => undefined);
    await queue.close().catch(() => undefined);
    redis.disconnect();
    await pool.end();
  });
