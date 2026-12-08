import type pg from "pg";
import type { ProviderCallLog, ProviderCallOutcome } from "../adapters/fake-provider.js";
import type { Channel } from "../domain/channel-strategy.js";
import type { NotificationPayload, NotificationStatus } from "../domain/notifications.js";
import type { DeliveryContext, DeliveryRow, DeliveryStore } from "../workers/delivery-processor.js";

// PATTERN: Repository. All SQL for deliveries (and the notification status they drive) lives here.
export class PgDeliveryStore implements DeliveryStore {
  constructor(private readonly pool: pg.Pool) {}

  async loadContext(notificationId: string): Promise<DeliveryContext | null> {
    const { rows } = await this.pool.query<{
      user_id: string;
      payload: NotificationPayload;
      has_prefs: boolean;
      push: boolean | null;
      email: boolean | null;
      sms: boolean | null;
      whatsapp: boolean | null;
      quiet_hours_start: string | null;
      quiet_hours_end: string | null;
      time_zone: string | null;
    }>(
      `SELECT n.user_id, n.payload, p.user_id IS NOT NULL AS has_prefs,
              p.push, p.email, p.sms, p.whatsapp, p.quiet_hours_start::text, p.quiet_hours_end::text, p.time_zone
       FROM notifications n
       LEFT JOIN user_preferences p ON p.client_id = n.client_id AND p.user_id = n.user_id
       WHERE n.id = $1`,
      [notificationId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      notificationId,
      userId: row.user_id,
      payload: row.payload,
      preferences: row.has_prefs
        ? {
            push: row.push === true,
            email: row.email === true,
            sms: row.sms === true,
            whatsapp: row.whatsapp === true,
            quietHoursStart: row.quiet_hours_start,
            quietHoursEnd: row.quiet_hours_end,
            timeZone: row.time_zone ?? "UTC",
          }
        : null,
    };
  }

  async ensureDelivery(notificationId: string, channel: Channel): Promise<DeliveryRow> {
    // Dedupe: the UNIQUE (notification_id, channel) constraint means a second insert
    // for the same channel does nothing, however many workers or jobs try at once.
    await this.pool.query(
      `INSERT INTO deliveries (notification_id, channel) VALUES ($1, $2)
       ON CONFLICT (notification_id, channel) DO NOTHING`,
      [notificationId, channel],
    );
    const { rows } = await this.pool.query<DeliveryRow>(
      "SELECT id, status FROM deliveries WHERE notification_id = $1 AND channel = $2",
      [notificationId, channel],
    );
    const row = rows[0];
    if (!row) throw new Error("Delivery row missing right after insert");
    return row;
  }

  async claim(deliveryId: string, leaseMs: number): Promise<boolean> {
    // One atomic UPDATE: of two workers racing for the same row, only one gets RETURNING
    // a row. A claim older than its lease (its worker died) can be taken over.
    const { rowCount } = await this.pool.query(
      `UPDATE deliveries
       SET claimed_until = now() + make_interval(secs => $2::double precision / 1000),
           attempts = attempts + 1, updated_at = now()
       WHERE id = $1 AND status = 'pending' AND (claimed_until IS NULL OR claimed_until < now())`,
      [deliveryId, leaseMs],
    );
    return rowCount === 1;
  }

  async markSent(deliveryId: string, providerMessageId: string): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET status = 'sent', provider_message_id = $2, last_error = NULL,
              claimed_until = NULL, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [deliveryId, providerMessageId],
    );
  }

  async markFailed(deliveryId: string, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET status = 'failed', last_error = $2, claimed_until = NULL, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [deliveryId, reason],
    );
  }

  async markNoChannels(notificationId: string): Promise<void> {
    await this.pool.query(
      `UPDATE notifications SET status = 'no_channels' WHERE id = $1 AND status IN ('accepted', 'queued')`,
      [notificationId],
    );
  }

  async settle(notificationId: string): Promise<NotificationStatus | null> {
    const { rows } = await this.pool.query<{ total: string; sent: string; pending: string }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE status = 'sent') AS sent,
              count(*) FILTER (WHERE status = 'pending') AS pending
       FROM deliveries WHERE notification_id = $1`,
      [notificationId],
    );
    const counts = rows[0];
    if (!counts || Number(counts.total) === 0 || Number(counts.pending) > 0) return null;

    const total = Number(counts.total);
    const sent = Number(counts.sent);
    const status: NotificationStatus = sent === total ? "delivered" : sent > 0 ? "partially_delivered" : "failed";
    await this.pool.query(
      `UPDATE notifications SET status = $2 WHERE id = $1 AND status IN ('accepted', 'queued')`,
      [notificationId, status],
    );
    return status;
  }
}

// PATTERN: Repository. The fake providers' call log (their "memory" of what they sent).
export class PgProviderCallLog implements ProviderCallLog {
  constructor(private readonly pool: pg.Pool) {}

  async findSuccess(provider: string, idempotencyKey: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ provider_message_id: string }>(
      `SELECT provider_message_id FROM provider_calls
       WHERE provider = $1 AND idempotency_key = $2 AND outcome = 'success'`,
      [provider, idempotencyKey],
    );
    return rows[0]?.provider_message_id ?? null;
  }

  async record(call: {
    deliveryId: string;
    provider: string;
    idempotencyKey: string;
    outcome: ProviderCallOutcome;
    providerMessageId: string | null;
  }): Promise<boolean> {
    // For "success", the partial unique index allows only one per (provider, key).
    // ON CONFLICT ... DO NOTHING turns a second success into "nothing inserted".
    const { rowCount } = await this.pool.query(
      `INSERT INTO provider_calls (delivery_id, provider, idempotency_key, outcome, provider_message_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider, idempotency_key) WHERE outcome = 'success' DO NOTHING`,
      [call.deliveryId, call.provider, call.idempotencyKey, call.outcome, call.providerMessageId],
    );
    return rowCount === 1;
  }
}
