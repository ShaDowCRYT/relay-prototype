import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

// Any fixed number works; it just has to be the same for every process running migrations.
const MIGRATION_LOCK_ID = 5441_0001;

const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;

export class MigrationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MigrationError";
  }
}

/** Migration files that have not run yet, in filename order. Pure, so it is easy to test. */
export function pendingMigrations(files: readonly string[], applied: ReadonlySet<string>): string[] {
  const invalid = files.filter((file) => file.endsWith(".sql") && !FILE_PATTERN.test(file));
  if (invalid.length > 0) {
    throw new MigrationError(`Badly named migration file(s): ${invalid.join(", ")}`);
  }
  return files
    .filter((file) => FILE_PATTERN.test(file))
    .sort()
    .filter((file) => !applied.has(file));
}

/**
 * Applies every pending migration, each in its own transaction.
 * A failed migration rolls back fully and stops the run. The original pg error
 * is kept in `error.cause` (so callers can read `cause.code`).
 */
export async function runMigrations(pool: pg.Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  const client = await pool.connect();
  try {
    // Stops two processes migrating at the same time.
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const toRun = pendingMigrations(await fs.readdir(dir), new Set(rows.map((row) => row.name)));

    for (const name of toRun) {
      const sql = await fs.readFile(path.join(dir, name), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new MigrationError(`Migration ${name} failed`, { cause: error });
      }
    }
    return toRun;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
}
