// The no-duplicates database checks, shared by the Phase 5b drills.
// Every PASS/FAIL comes from the database only.
import type pg from "pg";

export type Reporter = { out: (line: string) => void; check: (label: string, ok: boolean, detail?: string) => void };

async function num(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(sql, params);
  return Number(rows[0]?.n ?? 0);
}

/** `keyPattern` is a LIKE pattern for this run's Idempotency-Keys (for example "drill-a-%"). */
export async function runNoDuplicateChecks(pool: pg.Pool, keyPattern: string, { out, check }: Reporter): Promise<void> {
  const notifications = await num(pool, "SELECT count(*) AS n FROM notifications WHERE idempotency_key LIKE $1", [keyPattern]);
  const keysWithTwo = await num(
    pool,
    "SELECT count(*) AS n FROM (SELECT 1 FROM notifications WHERE idempotency_key LIKE $1 GROUP BY client_id, idempotency_key HAVING count(*) > 1) x",
    [keyPattern],
  );
  out(`notifications ${notifications}, keys with more than one notification ${keysWithTwo}`);
  check("exactly one notification per idempotency key", keysWithTwo === 0);

  const deliveries = await num(pool, "SELECT count(*) AS n FROM deliveries");
  const pairsWithTwo = await num(pool, "SELECT count(*) AS n FROM (SELECT 1 FROM deliveries GROUP BY notification_id, channel HAVING count(*) > 1) x");
  out(`delivery rows ${deliveries}, (notification, channel) pairs with more than one row ${pairsWithTwo}`);
  check("exactly one deliveries row per (notification, channel)", pairsWithTwo === 0);

  const expected = await num(
    pool,
    `SELECT coalesce(sum(p.push::int + p.email::int), 0) AS n FROM notifications n
     JOIN user_preferences p ON p.client_id = n.client_id AND p.user_id = n.user_id`,
  );
  check("delivery rows match the channels the users' preferences allow", deliveries === expected, `expected ${expected}`);

  const sent = await num(pool, "SELECT count(*) AS n FROM deliveries WHERE status = 'sent'");
  const dead = await num(pool, "SELECT count(*) AS n FROM deliveries WHERE status = 'dead'");
  const pending = await num(pool, "SELECT count(*) AS n FROM deliveries WHERE status = 'pending'");
  out(`deliveries: sent ${sent}, dead ${dead}, pending ${pending}`);
  check("every delivery ended sent or dead (none pending)", pending === 0 && sent + dead === deliveries);

  const { rows: statuses } = await pool.query<{ status: string; n: string }>(
    "SELECT status, count(*) AS n FROM notifications GROUP BY status ORDER BY status",
  );
  out(`notification statuses: ${statuses.map((s) => `${s.status} ${s.n}`).join(", ")}`);
  const unfinished = statuses.filter((s) => s.status === "accepted" || s.status === "queued").reduce((a, s) => a + Number(s.n), 0);
  check("every notification has a final status", unfinished === 0, `unfinished ${unfinished}`);

  const outboxPending = await num(pool, "SELECT count(*) AS n FROM outbox WHERE status <> 'published'");
  check("every outbox row was published", outboxPending === 0, `not published ${outboxPending}`);

  const maxSuccess = await num(
    pool,
    "SELECT coalesce(max(n), 0) AS n FROM (SELECT count(*) AS n FROM provider_calls WHERE outcome = 'success' GROUP BY delivery_id) x",
  );
  const successRows = await num(pool, "SELECT count(*) AS n FROM provider_calls WHERE outcome = 'success'");
  check("provider success rows per delivery <= 1 (no message really sent twice)", maxSuccess <= 1, `max ${maxSuccess}`);
  check("successful provider sends equal sent deliveries", successRows === sent, `success rows ${successRows}, sent ${sent}`);

  const deadWithoutLetter = await num(
    pool,
    `SELECT count(*) AS n FROM deliveries d WHERE d.status = 'dead'
     AND NOT EXISTS (SELECT 1 FROM dead_letters l WHERE l.delivery_id = d.id AND l.retried_at IS NULL)`,
  );
  check("every dead delivery has its dead letter", deadWithoutLetter === 0, `missing ${deadWithoutLetter}`);

  const { rows: outcomes } = await pool.query<{ outcome: string; n: string }>(
    "SELECT outcome, count(*) AS n FROM provider_calls GROUP BY outcome ORDER BY outcome",
  );
  const calls = outcomes.reduce((a, o) => a + Number(o.n), 0);
  out(`provider calls ${calls} vs deliveries ${deliveries}; by outcome: ${outcomes.map((o) => `${o.outcome} ${o.n}`).join(", ")}`);
}
