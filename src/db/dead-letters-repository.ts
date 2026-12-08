import type pg from "pg";
import type { DeadLetterStore, DeadLetterView, RequeueResult } from "../domain/dead-letters.js";
import { withTransaction } from "./transaction.js";

// PATTERN: Repository. All SQL for dead letters lives here.
// Every query joins up to notifications.client_id, so a client only ever sees its own.
export class PgDeadLetterStore implements DeadLetterStore {
  constructor(private readonly pool: pg.Pool) {}

  async listForClient(clientId: string, limit: number): Promise<DeadLetterView[]> {
    const { rows } = await this.pool.query<{
      id: string;
      delivery_id: string;
      notification_id: string;
      channel: string;
      reason: string;
      created_at: Date;
      retried_at: Date | null;
    }>(
      `SELECT dl.id, dl.delivery_id, d.notification_id, d.channel, dl.reason, dl.created_at, dl.retried_at
       FROM dead_letters dl
       JOIN deliveries d ON d.id = dl.delivery_id
       JOIN notifications n ON n.id = d.notification_id
       WHERE n.client_id = $1
       ORDER BY dl.created_at DESC
       LIMIT $2`,
      [clientId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      deliveryId: r.delivery_id,
      notificationId: r.notification_id,
      channel: r.channel,
      reason: r.reason,
      createdAt: r.created_at,
      retriedAt: r.retried_at,
    }));
  }

  async requeueForClient(clientId: string, deadLetterId: string): Promise<RequeueResult> {
    return withTransaction(this.pool, async (tx) => {
      // FOR UPDATE locks the dead letter and its delivery, so two retry clicks at the
      // same moment cannot both reset the delivery.
      const { rows } = await tx.query<{ retried_at: Date | null; delivery_id: string; status: string; notification_id: string }>(
        `SELECT dl.retried_at, d.id AS delivery_id, d.status, d.notification_id
         FROM dead_letters dl
         JOIN deliveries d ON d.id = dl.delivery_id
         JOIN notifications n ON n.id = d.notification_id
         WHERE dl.id = $1 AND n.client_id = $2
         FOR UPDATE OF dl, d`,
        [deadLetterId, clientId],
      );
      const found = rows[0];
      if (!found) return { kind: "not_found" };
      if (found.retried_at !== null || found.status !== "dead") return { kind: "already_retried" };

      await tx.query("UPDATE dead_letters SET retried_at = now() WHERE id = $1", [deadLetterId]);
      // A fresh set of attempts. The delivery id (= provider idempotency key) stays the same.
      await tx.query(
        `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(),
                claimed_until = NULL, updated_at = now()
         WHERE id = $1`,
        [found.delivery_id],
      );
      await tx.query("UPDATE notifications SET status = 'queued' WHERE id = $1", [found.notification_id]);
      return { kind: "requeued", deadLetterId, deliveryId: found.delivery_id, notificationId: found.notification_id };
    });
  }
}
