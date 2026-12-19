import type pg from "pg";
import { describe, expect, it } from "vitest";
import { PgNotificationStore } from "../src/db/notifications-repository.js";

// Checks the ORDER of the real repository's SQL inside its transaction, using a
// scripted stand-in for Postgres (no database needed). What the real database does
// with these statements (ON CONFLICT, the unique key) is proven in
// docs/proofs/phase-2-accept-outbox.txt and docs/proofs/phase-4-no-duplicates.txt.

type Script = {
  /** Rows the INSERT ... RETURNING gives back: one row = created, none = key already used. */
  inserted: Array<{ id: string; created_at: Date }>;
  existing?: Array<{ id: string; created_at: Date; same_request: boolean }>;
  failOutbox?: Error;
};

function fakePool(script: Script) {
  const log: string[] = [];
  const client = {
    query: async (sql: string) => {
      const kind = sql.trim().split(/\s+/).slice(0, 3).join(" ");
      log.push(kind);
      if (kind.startsWith("INSERT INTO notifications")) return { rows: script.inserted };
      if (kind.startsWith("INSERT INTO outbox")) {
        if (script.failOutbox) throw script.failOutbox;
        return { rows: [] };
      }
      if (kind.startsWith("SELECT id, created_at,")) return { rows: script.existing ?? [] };
      return { rows: [] }; // BEGIN / COMMIT / ROLLBACK
    },
    release: () => log.push("release"),
  };
  const pool = { connect: async () => client } as unknown as pg.Pool;
  return { pool, log };
}

const input = {
  clientId: "00000000-0000-4000-8000-000000000001",
  userId: "user-0001",
  idempotencyKey: "key-1",
  payload: { title: "Hi", body: "Hello" },
};
const ORIGINAL = { id: "10000000-0000-4000-8000-000000000001", created_at: new Date("2026-12-08T10:00:00Z") };

describe("PgNotificationStore.accept (idempotent accept, added in Phase 4)", () => {
  it("a new key: notification AND outbox row inserted inside ONE transaction, then committed", async () => {
    const { pool, log } = fakePool({ inserted: [ORIGINAL] });
    const result = await new PgNotificationStore(pool).accept(input);
    expect(result).toEqual({ kind: "created", notification: { id: ORIGINAL.id, createdAt: ORIGINAL.created_at } });
    expect(log).toEqual(["BEGIN", "INSERT INTO notifications", "INSERT INTO outbox", "COMMIT", "release"]);
  });

  it("a repeated key with the same request: NO second outbox row, the original id comes back", async () => {
    const { pool, log } = fakePool({ inserted: [], existing: [{ ...ORIGINAL, same_request: true }] });
    const result = await new PgNotificationStore(pool).accept(input);
    expect(result).toEqual({ kind: "replayed", notification: { id: ORIGINAL.id, createdAt: ORIGINAL.created_at } });
    expect(log).not.toContain("INSERT INTO outbox");
    expect(log).toEqual(["BEGIN", "INSERT INTO notifications", "SELECT id, created_at,", "COMMIT", "release"]);
  });

  it("a repeated key with a different request: mismatch, and still no outbox row", async () => {
    const { pool, log } = fakePool({ inserted: [], existing: [{ ...ORIGINAL, same_request: false }] });
    expect(await new PgNotificationStore(pool).accept(input)).toEqual({ kind: "mismatch" });
    expect(log).not.toContain("INSERT INTO outbox");
  });

  it("if the outbox insert fails, everything rolls back and the real pg error reaches the caller", async () => {
    // Real pg error shape (rule 4): code on the error object.
    const pgError = Object.assign(new Error('null value in column "notification_id" violates not-null constraint'), { code: "23502" });
    const { pool, log } = fakePool({ inserted: [ORIGINAL], failOutbox: pgError });
    await expect(new PgNotificationStore(pool).accept(input)).rejects.toMatchObject({ code: "23502" });
    expect(log).toEqual(["BEGIN", "INSERT INTO notifications", "INSERT INTO outbox", "ROLLBACK", "release"]);
    expect(log).not.toContain("COMMIT");
  });
});
