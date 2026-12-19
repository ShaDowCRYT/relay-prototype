import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../src/db/migrator.js";

// Locks in schema rules the workers depend on, by reading the migration SQL.
// No database needed. The real-Postgres proof is docs/proofs/phase-1-schema-check.txt.
const sql = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((file) => file.endsWith(".sql"))
  .map((file) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"))
  .join("\n")
  .replace(/\s+/g, " ");

describe("schema rules", () => {
  it("has a partial index on outbox for due pending rows only (fast poller, migration 0008)", () => {
    expect(sql).toContain(
      "CREATE INDEX outbox_pending_next_attempt_idx ON outbox (next_attempt_at) WHERE status = 'pending'",
    );
    // The original created_at index was replaced, not left behind as dead weight.
    expect(sql).toContain("DROP INDEX outbox_pending_created_at_idx");
  });

  it("lets an outbox row give up with status 'failed' (poison rows, migration 0008)", () => {
    expect(sql).toContain("ADD CONSTRAINT outbox_status_check CHECK (status IN ('pending', 'published', 'failed'))");
  });

  it("has a partial index on deliveries for pending rows by next_attempt_at (stuck scan, migration 0010)", () => {
    expect(sql).toContain(
      "CREATE INDEX deliveries_pending_next_attempt_idx ON deliveries (next_attempt_at) WHERE status = 'pending'",
    );
    // The original updated_at index was replaced, not left behind as dead weight.
    expect(sql).toContain("DROP INDEX deliveries_pending_updated_at_idx");
  });

  it("lets the provider record at most one success per idempotency key (migration 0009)", () => {
    expect(sql).toContain(
      "CREATE UNIQUE INDEX provider_calls_one_success_per_key ON provider_calls (provider, idempotency_key) WHERE outcome = 'success'",
    );
  });

  it.each([
    ["notifications.status", "status text NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted', 'queued', 'delivered', 'partially_delivered', 'failed', 'no_channels'))"],
    ["outbox.status", "status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published'))"],
    ["deliveries.status", "status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'dead'))"],
    ["deliveries.channel", "channel text NOT NULL CHECK (channel IN ('push', 'email', 'sms', 'whatsapp'))"],
    ["provider_calls.outcome", "outcome text NOT NULL CHECK (outcome IN ('success', 'failure', 'timeout'))"],
  ])("protects %s with a CHECK constraint", (_column, definition) => {
    expect(sql).toContain(definition);
  });
});
