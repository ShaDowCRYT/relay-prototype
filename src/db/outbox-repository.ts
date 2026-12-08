import type pg from "pg";
import type { OutboxBatch, OutboxRow, OutboxStore } from "../workers/outbox-relay.js";
import { withTransaction } from "./transaction.js";

// PATTERN: Repository. All SQL for the outbox table lives here.
export class PgOutboxStore implements OutboxStore {
  constructor(private readonly pool: pg.Pool) {}

  async claimPending<T>(limit: number, work: (batch: OutboxBatch) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, async (tx) => {
      // PATTERN: Outbox. FOR UPDATE locks the claimed rows until we commit.
      // SKIP LOCKED means a second relay skips rows another relay holds instead of
      // waiting, so several relays can run side by side without double-claiming.
      // Only rows that are due: a row that failed recently waits its turn, so it
      // cannot block the rows behind it. Uses outbox_pending_next_attempt_idx.
      const { rows } = await tx.query<{ id: string; notification_id: string; attempts: number }>(
        `SELECT id, notification_id, attempts FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [limit],
      );

      const batch: OutboxBatch = {
        rows: rows.map((r): OutboxRow => ({ id: r.id, notificationId: r.notification_id, attempts: r.attempts })),
        markPublished: async (ids) => {
          await tx.query(
            `UPDATE outbox SET status = 'published', published_at = now(), attempts = attempts + 1, last_error = NULL
             WHERE id = ANY($1::uuid[])`,
            [ids],
          );
          // Only move "accepted" forward. A republish after a crash must never
          // overwrite a later status the delivery worker has already set.
          await tx.query(
            `UPDATE notifications SET status = 'queued'
             WHERE status = 'accepted'
               AND id IN (SELECT notification_id FROM outbox WHERE id = ANY($1::uuid[]))`,
            [ids],
          );
        },
        scheduleRetry: async (id, delayMs, reason) => {
          await tx.query(
            `UPDATE outbox
             SET attempts = attempts + 1, last_error = $2,
                 next_attempt_at = now() + make_interval(secs => $3::double precision / 1000)
             WHERE id = $1`,
            [id, reason, delayMs],
          );
        },
        markFailed: async (id, reason) => {
          await tx.query(
            `UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1`,
            [id, reason],
          );
          // The client can see this through GET /v1/notifications/:id.
          await tx.query(
            `UPDATE notifications SET status = 'failed'
             WHERE status = 'accepted' AND id = (SELECT notification_id FROM outbox WHERE id = $1)`,
            [id],
          );
        },
      };

      return work(batch);
    });
  }
}
