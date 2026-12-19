// Phase 4 proof: no duplicates, with failures and crashes. Runs the REAL system:
// the API, the outbox relay, and two delivery workers (FAKE_FAIL_RATE=0.3), started
// here as child processes. During the run it force-kills the relay once and one
// worker once (like pulling the plug), then restarts them.
//
// Sends 2,000 notifications, then sends 500 of them AGAIN with the same
// Idempotency-Key. Every PASS/FAIL comes from the database only. Prints counts.
//
// Usage (start from an empty database: npm run dev:reset; stop any API/workers first):
//   tsx --env-file=.env scripts/proof-no-duplicates.ts [--append] [--negative-control]
// Output: printed, and saved to docs/proofs/phase-4-no-duplicates.txt (--append adds a run).
// --negative-control (NODE_ENV development/test only): the workers run with UNSAFE_NO_DEDUPE=true
// (providers ignore the idempotency key, the claim is skipped). The SAME checks then
// must report FAIL; that shows they really can see duplicates. Saved to phase-4-negative-control.txt.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createPool } from "../src/db/pool.js";
import { SEED_CLIENT_ID } from "../src/db/seed-data.js";
import { fakeProviderSwitchAllowed, loadConfig, loadNodeEnv, loadSeedConfig } from "../src/lib/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NEGATIVE = process.argv.includes("--negative-control");
const OUT_FILE = path.join(ROOT, "docs", "proofs", NEGATIVE ? "phase-4-negative-control.txt" : "phase-4-no-duplicates.txt");
const TOTAL = 2000;
const DUPLICATES = 500;
const SEND_CONCURRENCY = 25;
const FINISH_TIMEOUT_MS = 10 * 60_000;

const config = loadConfig();
const { RELAY_DEV_API_KEY } = loadSeedConfig();
const api = `http://localhost:${config.PORT}`;
const pool = createPool(config.DATABASE_URL, 3);
const runId = new Date().toISOString().slice(11, 19).replace(/:/g, "");
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), `relay-proof-${runId}-`));
const lines: string[] = [];
let failures = 0;

function out(line: string) {
  lines.push(line);
  process.stdout.write(`${line}\n`);
}
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
const stamp = () => new Date().toISOString().slice(11, 19);
const num = async (sql: string, params: unknown[] = []) => {
  const { rows } = await pool.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
};

// ---- child processes --------------------------------------------------------

type Proc = { name: string; child: ChildProcess; log: string };
const running = new Set<Proc>();

// One node process per service (node --import tsx), so killing it kills the real thing.
function start(name: string, entry: string, extraEnv: Record<string, string> = {}): Proc {
  const log = path.join(logDir, `${name}-${Date.now()}.log`);
  const fd = fs.openSync(log, "w");
  const child = spawn(process.execPath, ["--env-file=.env", "--import", "tsx", entry], {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", fd, fd],
    windowsHide: true,
  });
  const proc = { name, child, log };
  running.add(proc);
  return proc;
}

async function waitForLog(proc: Proc, text: string, timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fs.existsSync(proc.log) && fs.readFileSync(proc.log, "utf8").includes(text)) return;
    await sleep(200);
  }
  throw new Error(`${proc.name} did not log "${text}" in time`);
}

/** Pull the plug: no shutdown code runs (SIGKILL; on Windows, TerminateProcess). */
function forceKill(proc: Proc) {
  proc.child.kill("SIGKILL");
  running.delete(proc);
}

const WORKER_ENV: Record<string, string> = {
  FAKE_FAIL_RATE: "0.3",
  FAKE_TIMEOUT_RATE: "0.05",
  DELIVERY_CONCURRENCY: "10",
  ...(NEGATIVE ? { UNSAFE_NO_DEDUPE: "true", NODE_ENV: "development" } : {}),
};
const startApi = () => start("api", "src/index.ts");
const startRelay = () => start("relay", "src/workers/run-outbox-relay.ts");
const startWorker = (name: string) => start(name, "src/workers/run-delivery-worker.ts", WORKER_ENV);

// ---- sending ---------------------------------------------------------------

async function send(key: string, userId: string) {
  const res = await fetch(`${api}/v1/notifications`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${RELAY_DEV_API_KEY}`, "idempotency-key": key },
    body: JSON.stringify({ userId, title: "Phase 4 proof", body: `Message for ${key}` }),
  });
  const json = (await res.json()) as { id?: string };
  return { status: res.status, id: json.id ?? "", replayed: res.headers.get("idempotent-replayed") === "true" };
}

async function sendAll(items: Array<{ key: string; userId: string }>, onProgress: (done: number) => Promise<void>) {
  const results: Array<{ status: number; id: string; replayed: boolean }> = [];
  for (let i = 0; i < items.length; i += SEND_CONCURRENCY) {
    const batch = items.slice(i, i + SEND_CONCURRENCY);
    results.push(...(await Promise.all(batch.map((item) => send(item.key, item.userId)))));
    await onProgress(results.length);
  }
  return results;
}

// ---- the run ---------------------------------------------------------------

async function main() {
  const append = process.argv.includes("--append");
  if (NEGATIVE && !fakeProviderSwitchAllowed(loadNodeEnv())) {
    throw new Error("--negative-control only runs with NODE_ENV=development or test.");
  }
  out(`=== Phase 4 ${NEGATIVE ? "NEGATIVE CONTROL" : "no-duplicates proof"}, run ${runId} (started ${stamp()} UTC) ===`);
  out(`Real API, outbox relay and 2 delivery workers; FAKE_FAIL_RATE=0.3, FAKE_TIMEOUT_RATE=0.05; retries 5; breaker 5/10 s.`);
  if (NEGATIVE) {
    out("NEGATIVE CONTROL: workers run with UNSAFE_NO_DEDUPE=true -> the fake providers IGNORE the idempotency key and the");
    out("worker SKIPS its claim. Same script, same checks, nothing weakened. Expected: RESULT FAIL on the duplicate checks.");
    out("A PASS here would mean the checks cannot see duplicates at all.");
  }

  const before = await num("SELECT count(*) AS n FROM notifications");
  if (before !== 0) throw new Error(`Database is not empty (${before} notifications). Run npm run dev:reset first.`);
  if (await fetch(`${api}/health`).then(() => true, () => false)) {
    throw new Error("Something is already answering on the API port. Stop the API and workers first.");
  }

  // Users WITHOUT quiet hours only: otherwise push for some users would wait until morning.
  const { rows: users } = await pool.query<{ user_id: string }>(
    "SELECT user_id FROM user_preferences WHERE client_id = $1 AND quiet_hours_start IS NULL ORDER BY user_id",
    [SEED_CLIENT_ID],
  );
  const items = Array.from({ length: TOTAL }, (_, i) => ({
    key: `p4-${runId}-${i + 1}`,
    userId: users[i % users.length]?.user_id ?? "user-0001",
  }));
  out(`Users: ${users.length} seeded users without quiet hours.`);

  const apiProc = startApi();
  await waitForLog(apiProc, "Relay API listening");
  let relay = startRelay();
  await waitForLog(relay, "Outbox relay started");
  let workerA = startWorker("worker-a");
  const workerB = startWorker("worker-b");
  await Promise.all([waitForLog(workerA, "Recovery run"), waitForLog(workerB, "Recovery run")]);
  if (NEGATIVE) {
    // Make sure the switch really reached both workers, so a FAIL is caused by it.
    await Promise.all([waitForLog(workerA, "UNSAFE_NO_DEDUPE is ON"), waitForLog(workerB, "UNSAFE_NO_DEDUPE is ON")]);
    out(`${stamp()}  both workers logged "UNSAFE_NO_DEDUPE is ON"`);
  }
  out(`${stamp()}  started API, outbox relay, worker A, worker B`);

  // Kill the relay after 600 sends, restart it after 1,200: notifications accepted
  // meanwhile wait in the outbox and must still all go out.
  let relayKilled = false;
  let relayRestarted = false;
  const first = await sendAll(items, async (done) => {
    if (!relayKilled && done >= 600) {
      forceKill(relay);
      relayKilled = true;
      out(`${stamp()}  FORCE-KILLED the outbox relay after ${done} notifications sent`);
    }
    if (relayKilled && !relayRestarted && done >= 1200) {
      relay = startRelay();
      await waitForLog(relay, "Outbox relay started");
      relayRestarted = true;
      out(`${stamp()}  restarted the outbox relay (after ${done} sent)`);
    }
  });

  // Send 500 of them again with the SAME Idempotency-Key (and the same body).
  const second = await sendAll(items.slice(0, DUPLICATES), async () => undefined);
  out(`${stamp()}  sent ${TOTAL} notifications, then ${DUPLICATES} of them again with the same Idempotency-Key`);
  const sameId = second.filter((r, i) => r.status === 202 && r.replayed && r.id === first[i]?.id).length;
  out(`API answers (info only, not a check): first-time 202 ${first.filter((r) => r.status === 202).length}/${TOTAL}; repeats answered 202 with the original id and Idempotent-Replayed ${sameId}/${DUPLICATES}`);

  // Kill worker A in the middle of delivering, then restart it.
  while ((await num("SELECT count(*) AS n FROM deliveries WHERE status = 'sent'")) < 800) await sleep(250);
  const crashWindowBefore = await num(
    `SELECT count(*) AS n FROM deliveries d WHERE status = 'pending' AND EXISTS (
       SELECT 1 FROM provider_calls c WHERE c.delivery_id = d.id AND c.outcome = 'success')`,
  );
  forceKill(workerA);
  out(`${stamp()}  FORCE-KILLED worker A mid-run (deliveries sent so far: ${await num("SELECT count(*) AS n FROM deliveries WHERE status = 'sent'")})`);
  await sleep(1000);
  const crashWindow = await num(
    `SELECT count(*) AS n FROM deliveries d WHERE status = 'pending' AND EXISTS (
       SELECT 1 FROM provider_calls c WHERE c.delivery_id = d.id AND c.outcome = 'success')`,
  );
  out(`deliveries the provider had SENT but no worker had saved yet (the crash window, includes worker B's sends in flight): ${crashWindow} (just before the kill: ${crashWindowBefore})`);
  await sleep(2000);
  workerA = startWorker("worker-a2");
  await waitForLog(workerA, "Recovery run");
  out(`${stamp()}  restarted worker A`);

  // Wait (from the database) until every notification has a final status.
  const waitStarted = Date.now();
  for (;;) {
    const open = await num("SELECT count(*) AS n FROM notifications WHERE status IN ('accepted', 'queued')");
    const pending = await num("SELECT count(*) AS n FROM deliveries WHERE status = 'pending'");
    if (open === 0 && pending === 0) break;
    if (Date.now() - waitStarted > FINISH_TIMEOUT_MS) {
      out(`${stamp()}  still unfinished after ${FINISH_TIMEOUT_MS / 60_000} min: notifications open ${open}, deliveries pending ${pending}`);
      break;
    }
    await sleep(2000);
  }
  out(`${stamp()}  everything finished ${Math.round((Date.now() - waitStarted) / 1000)} s after the restart`);
  await sleep(3000); // let any last re-run (a stalled job from the killed worker) touch the rows first

  // ---- checks: database only ----
  out("--- checks (database only) ---");
  const like = `p4-${runId}-%`;
  const notifications = await num("SELECT count(*) AS n FROM notifications WHERE idempotency_key LIKE $1", [like]);
  const distinctKeys = await num("SELECT count(DISTINCT (client_id, idempotency_key)) AS n FROM notifications WHERE idempotency_key LIKE $1", [like]);
  const keysWithTwo = await num(
    "SELECT count(*) AS n FROM (SELECT idempotency_key FROM notifications WHERE idempotency_key LIKE $1 GROUP BY client_id, idempotency_key HAVING count(*) > 1) x",
    [like],
  );
  out(`notifications ${notifications}, distinct idempotency keys ${distinctKeys}, keys with more than one notification ${keysWithTwo}`);
  check("exactly one notification per idempotency key (2,000 keys, 2,500 requests)", notifications === TOTAL && distinctKeys === TOTAL && keysWithTwo === 0);

  const deliveries = await num("SELECT count(*) AS n FROM deliveries");
  const pairs = await num("SELECT count(DISTINCT (notification_id, channel)) AS n FROM deliveries");
  const pairsWithTwo = await num("SELECT count(*) AS n FROM (SELECT 1 FROM deliveries GROUP BY notification_id, channel HAVING count(*) > 1) x");
  out(`delivery rows ${deliveries}, distinct (notification, channel) ${pairs}, pairs with more than one row ${pairsWithTwo}`);
  check("exactly one deliveries row per (notification, channel)", deliveries === pairs && pairsWithTwo === 0);

  const expected = await num(
    `SELECT coalesce(sum(p.push::int + p.email::int), 0) AS n FROM notifications n
     JOIN user_preferences p ON p.client_id = n.client_id AND p.user_id = n.user_id`,
  );
  check("delivery rows match the channels the users' preferences allow", deliveries === expected, `expected ${expected}`);

  const sent = await num("SELECT count(*) AS n FROM deliveries WHERE status = 'sent'");
  const dead = await num("SELECT count(*) AS n FROM deliveries WHERE status = 'dead'");
  const pending = await num("SELECT count(*) AS n FROM deliveries WHERE status = 'pending'");
  const other = deliveries - sent - dead - pending;
  out(`deliveries: sent ${sent}, dead ${dead}, pending ${pending}, other ${other}`);
  check("every delivery ended sent or dead (none pending)", pending === 0 && other === 0);

  const { rows: statuses } = await pool.query<{ status: string; n: string }>(
    "SELECT status, count(*) AS n FROM notifications GROUP BY status ORDER BY status",
  );
  out(`notification statuses: ${statuses.map((s) => `${s.status} ${s.n}`).join(", ")}`);
  const unfinished = statuses.filter((s) => s.status === "accepted" || s.status === "queued").reduce((a, s) => a + Number(s.n), 0);
  check("every notification has a final status", unfinished === 0, `unfinished ${unfinished}`);

  const maxSuccess = await num(
    `SELECT coalesce(max(n), 0) AS n FROM (
       SELECT count(*) AS n FROM provider_calls WHERE outcome = 'success' GROUP BY delivery_id) x`,
  );
  const successRows = await num("SELECT count(*) AS n FROM provider_calls WHERE outcome = 'success'");
  check("provider success rows per delivery <= 1 (no message really sent twice)", maxSuccess <= 1, `max ${maxSuccess}`);
  check("successful provider sends equal sent deliveries", successRows === sent, `success rows ${successRows}, sent ${sent}`);
  const sentTwice = await num(
    "SELECT count(*) AS n FROM (SELECT delivery_id FROM provider_calls WHERE outcome = 'success' GROUP BY delivery_id HAVING count(*) > 1) x",
  );
  out(`info: deliveries really sent more than once: ${sentTwice}; extra real sends: ${successRows - (successRows > 0 ? await num("SELECT count(DISTINCT delivery_id) AS n FROM provider_calls WHERE outcome = 'success'") : 0)}`);

  const { rows: outcomes } = await pool.query<{ outcome: string; n: string }>(
    "SELECT outcome, count(*) AS n FROM provider_calls GROUP BY outcome ORDER BY outcome",
  );
  const calls = outcomes.reduce((a, o) => a + Number(o.n), 0);
  out(`provider calls ${calls} vs deliveries ${deliveries} (${(calls / Math.max(deliveries, 1)).toFixed(2)} calls per delivery)`);
  out(`provider calls by outcome: ${outcomes.map((o) => `${o.outcome} ${o.n}`).join(", ")}`);
  out(`dead letters: ${await num("SELECT count(*) AS n FROM dead_letters")}; outbox rows still pending: ${await num("SELECT count(*) AS n FROM outbox WHERE status = 'pending'")}`);

  out(failures === 0 ? "RESULT: PASS" : `RESULT: FAIL (${failures})`);
  out(`(process logs for this run: ${path.basename(logDir)} in the system temp folder)`);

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
    for (const proc of running) proc.child.kill("SIGKILL");
    await pool.end();
  });

