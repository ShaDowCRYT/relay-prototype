import type pg from "pg";
import type { ProviderCallLog, ProviderCallOutcome } from "../adapters/fake-provider.js";
import type { Channel } from "../domain/channel-strategy.js";
import type { NotificationPayload, NotificationStatus } from "../domain/notifications.js";
import type { ClaimResult, DeliveryContext, DeliveryRow, DeliveryStore } from "../workers/delivery-processor.js";
import type { StuckDeliveryFinder } from "../workers/recovery.js";
import { withTransaction } from "./transaction.js";

// PATTERN: Repository. All SQL for deliveries (and the notification status they drive) lives here.
export class PgDeliveryStore implements DeliveryStore, StuckDeliveryFinder {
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
      `SELECT id, status, attempts, breaker_deferrals AS "breakerDeferrals"
       FROM deliveries WHERE notification_id = $1 AND channel = $2`,
      [notificationId, channel],
    );
    const row = rows[0];
    if (!row) throw new Error("Delivery row missing right after insert");
    return row;
  }

  async claim(deliveryId: string, leaseMs: number): Promise<ClaimResult> {
    // One atomic UPDATE: of two workers racing for the same row, only one changes it.
    // Only due rows (next_attempt_at reached) can be claimed. A claim older than its
    // lease (its worker died) can be taken over. "Due" uses Postgres's now(), the same
    // clock that wrote next_attempt_at, so clock differences can never matter.
    const { rowCount } = await this.pool.query(
      `UPDATE deliveries
       SET claimed_until = now() + make_interval(secs => $2::double precision / 1000), updated_at = now()
       WHERE id = $1 AND status = 'pending' AND next_attempt_at <= now()
         AND (claimed_until IS NULL OR claimed_until < now())`,
      [deliveryId, leaseMs],
    );
    if (rowCount === 1) return "claimed";
    // Not claimed: only say why (for logs and scheduling); the decision is already made.
    const { rows } = await this.pool.query<{ waiting: boolean }>(
      "SELECT next_attempt_at > now() AS waiting FROM deliveries WHERE id = $1",
      [deliveryId],
    );
    return rows[0]?.waiting ? "not_due" : "held";
  }

  // markSent, scheduleRetry and markDead mean the provider was really called, so the
  // run of breaker refusals is over: breaker_deferrals goes back to 0 (no growing wait).
  async markSent(deliveryId: string, providerMessageId: string): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET status = 'sent', provider_message_id = $2, last_error = NULL,
              attempts = attempts + 1, claimed_until = NULL, breaker_deferrals = 0, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [deliveryId, providerMessageId],
    );
  }

  async scheduleRetry(deliveryId: string, reason: string, delayMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries
       SET attempts = attempts + 1, last_error = $2, claimed_until = NULL, breaker_deferrals = 0, updated_at = now(),
           next_attempt_at = now() + make_interval(secs => $3::double precision / 1000)
       WHERE id = $1 AND status = 'pending'`,
      [deliveryId, reason, delayMs],
    );
  }

  async markDead(deliveryId: string, reason: string): Promise<void> {
    // Both or neither: a dead delivery always has its dead letter, and the other way round.
    await withTransaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE deliveries SET status = 'dead', attempts = attempts + 1, last_error = $2,
                claimed_until = NULL, breaker_deferrals = 0, updated_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [deliveryId, reason],
      );
      if (rowCount === 1) {
        await tx.query("INSERT INTO dead_letters (delivery_id, reason) VALUES ($1, $2)", [deliveryId, reason]);
      }
    });
  }

  async deferForBreaker(deliveryId: string, retryAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries SET next_attempt_at = $2, claimed_until = NULL,
              breaker_deferrals = breaker_deferrals + 1, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [deliveryId, retryAt],
    );
  }

  async nextDueAt(notificationId: string): Promise<Date | null> {
    // Rows held by another worker's live claim are that worker's job, so they are left out.
    const { rows } = await this.pool.query<{ next: Date | null }>(
      `SELECT min(next_attempt_at) AS next FROM deliveries
       WHERE notification_id = $1 AND status = 'pending'
         AND (claimed_until IS NULL OR claimed_until < now())`,
      [notificationId],
    );
    return rows[0]?.next ?? null;
  }

  async findStuckNotificationIds(stuckMs: number, limit: number): Promise<string[]> {
    // Uses deliveries_pending_next_attempt_idx. "Stuck" = overdue for its next try by
    // more than stuckMs, and either never claimed or its claim ran out that long ago.
    const { rows } = await this.pool.query<{ notification_id: string }>(
      `SELECT DISTINCT notification_id FROM deliveries
       WHERE status = 'pending'
         AND next_attempt_at < now() - make_interval(secs => $1::double precision / 1000)
         AND (claimed_until IS NULL OR claimed_until < now() - make_interval(secs => $1::double precision / 1000))
       LIMIT $2`,
      [stuckMs, limit],
    );
    return rows.map((r) => r.notification_id);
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
    // Every other finished row is dead (or 'failed' from Phase 3a data): both count as not delivered.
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
