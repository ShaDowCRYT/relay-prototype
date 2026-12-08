import type pg from "pg";
import type {
  AcceptInput,
  AcceptResult,
  NotificationStatus,
  NotificationStore,
  NotificationView,
} from "../domain/notifications.js";
import { withTransaction } from "./transaction.js";

type InsertedRow = { id: string; created_at: Date };
type ExistingRow = InsertedRow & { same_request: boolean };

// PATTERN: Repository. All SQL for notifications (and their outbox rows) lives here.
export class PgNotificationStore implements NotificationStore {
  constructor(private readonly pool: pg.Pool) {}

  async accept(input: AcceptInput): Promise<AcceptResult> {
    return withTransaction(this.pool, async (tx) => {
      // ON CONFLICT DO NOTHING: if another request already saved this key, insert
      // nothing and return no row. If that other request is still in flight, Postgres
      // waits for it to finish first, so two racing requests can never both "create".
      const inserted = await tx.query<InsertedRow>(
        `INSERT INTO notifications (client_id, user_id, idempotency_key, payload)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (client_id, idempotency_key) DO NOTHING
         RETURNING id, created_at`,
        [input.clientId, input.userId, input.idempotencyKey, input.payload],
      );

      const row = inserted.rows[0];
      if (row) {
        // PATTERN: Outbox. The "please deliver" event is saved in the SAME transaction
        // as the notification. Both commit together or neither does, so a crash can
        // never leave a saved notification that nobody will ever deliver.
        await tx.query("INSERT INTO outbox (notification_id) VALUES ($1)", [row.id]);
        return { kind: "created", notification: { id: row.id, createdAt: row.created_at } };
      }

      // The key was used before. jsonb "=" compares meaning, not text, so key order
      // in the payload does not matter.
      const existing = await tx.query<ExistingRow>(
        `SELECT id, created_at, (user_id = $3 AND payload = $4::jsonb) AS same_request
         FROM notifications
         WHERE client_id = $1 AND idempotency_key = $2`,
        [input.clientId, input.idempotencyKey, input.userId, JSON.stringify(input.payload)],
      );
      const original = existing.rows[0];
      if (!original) {
        throw new Error("Idempotency conflict reported but the original row was not found");
      }
      if (!original.same_request) {
        return { kind: "mismatch" };
      }
      return { kind: "replayed", notification: { id: original.id, createdAt: original.created_at } };
    });
  }

  async findForClient(clientId: string, notificationId: string): Promise<NotificationView | null> {
    const found = await this.pool.query<{
      id: string;
      user_id: string;
      status: NotificationStatus;
      created_at: Date;
    }>(
      `SELECT id, user_id, status, created_at FROM notifications
       WHERE id = $1 AND client_id = $2`,
      [notificationId, clientId],
    );
    const notification = found.rows[0];
    if (!notification) {
      return null;
    }

    const deliveries = await this.pool.query<{
      channel: string;
      status: string;
      attempts: number;
      last_error: string | null;
      updated_at: Date;
    }>(
      `SELECT channel, status, attempts, last_error, updated_at FROM deliveries
       WHERE notification_id = $1 ORDER BY channel`,
      [notificationId],
    );

    return {
      id: notification.id,
      userId: notification.user_id,
      status: notification.status,
      createdAt: notification.created_at,
      deliveries: deliveries.rows.map((d) => ({
        channel: d.channel,
        status: d.status,
        attempts: d.attempts,
        lastError: d.last_error,
        updatedAt: d.updated_at,
      })),
    };
  }
}
