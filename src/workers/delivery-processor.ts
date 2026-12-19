// Delivers one notification: choose channels, then for each channel claim the
// delivery row, ask the provider's circuit breaker, call the provider, and record
// the result (sent, retry later, or dead).
//
// How a second send is prevented (honest version): exactly-once delivery to an
// outside provider is impossible, because a worker can die after the provider sent
// the message but before we saved "sent". So the design is:
//   1. deliveries UNIQUE (notification_id, channel): never two rows for one channel
//   2. a claim (lease): only one worker at a time may send a delivery
//   3. the delivery id goes to the provider as its idempotency key on EVERY attempt,
//      so a retry after a crash or a timeout is answered "already sent"
// That is at-least-once CALLS, but at most one real send per delivery.

import type { ChannelAdapter, ChannelMessage } from "../adapters/channel-adapter.js";
import {
  chooseChannels,
  DEFAULT_PREFERENCES,
  type Channel,
  type UserPreferences,
} from "../domain/channel-strategy.js";
import { breakerDeferralMs, type CircuitBreaker } from "../domain/circuit-breaker.js";
import type { NotificationPayload, NotificationStatus } from "../domain/notifications.js";
import { isFinalAttempt, retryDelayMs, type RetryPolicy } from "../domain/retry-policy.js";
import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { withTimeout } from "../lib/timeout.js";

export type DeliveryContext = {
  notificationId: string;
  userId: string;
  payload: NotificationPayload;
  /** null when the user has no preferences row. */
  preferences: UserPreferences | null;
};

export type DeliveryRow = {
  id: string;
  status: "pending" | "sent" | "failed" | "dead";
  /** Attempts already finished (sent, failed and retried, or dead). */
  attempts: number;
  /** Breaker refusals in a row since the provider was last called (drives the growing wait). */
  breakerDeferrals: number;
};

/**
 * claimed: we hold the lease and may send.
 * not_due: its next try (retry or breaker wait) has not come yet.
 * held:    another worker holds a live claim.
 * Decided by the database's own clock, never the worker's: comparing a database time
 * with a worker time made brand-new rows look "not due" whenever the clocks differed.
 */
export type ClaimResult = "claimed" | "not_due" | "held";

export interface DeliveryStore {
  loadContext(notificationId: string): Promise<DeliveryContext | null>;
  /** Creates the (notification, channel) row if missing, and returns it. Never makes a second one. */
  ensureDelivery(notificationId: string, channel: Channel): Promise<DeliveryRow>;
  /** Takes the lease if the row is pending, due, and nobody holds a live claim. */
  claim(deliveryId: string, leaseMs: number): Promise<ClaimResult>;
  markSent(deliveryId: string, providerMessageId: string): Promise<void>;
  /** Counts the failed attempt, keeps the row pending, frees the claim, and sets the next try. */
  scheduleRetry(deliveryId: string, reason: string, delayMs: number): Promise<void>;
  /** Counts the final failed attempt, marks the row dead, and writes a dead letter (one transaction). */
  markDead(deliveryId: string, reason: string): Promise<void>;
  /** Breaker open: no attempt was made. Frees the claim, sets the next try, counts the refusal. */
  deferForBreaker(deliveryId: string, retryAt: Date): Promise<void>;
  /** Earliest next try among this notification's pending rows that nobody holds; null if none. */
  nextDueAt(notificationId: string): Promise<Date | null>;
  markNoChannels(notificationId: string): Promise<void>;
  /** Sets delivered / partially_delivered / failed once no delivery is pending. */
  settle(notificationId: string): Promise<NotificationStatus | null>;
}

export type DeliveryDeps = {
  store: DeliveryStore;
  adapters: ReadonlyMap<Channel, ChannelAdapter>;
  /** One breaker per provider name. */
  breakers: ReadonlyMap<string, CircuitBreaker>;
  retry: RetryPolicy;
  sendTimeoutMs: number;
  leaseMs: number;
  /** Longest growing wait after repeated breaker refusals. Missing = no growth (the breaker's own wait). */
  maxBreakerDeferralMs?: number;
  /** NEGATIVE CONTROL ONLY (UNSAFE_NO_DEDUPE): send without taking the claim. */
  unsafeSkipClaim?: boolean;
  now?: () => Date;
  random?: () => number;
};

export type ChannelOutcome =
  | "sent"
  | "sent_duplicate"
  | "retry_scheduled"
  | "dead"
  | "breaker_open"
  | "breaker_unavailable"
  | "not_due"
  | "already_done"
  | "claimed_elsewhere";

export type DeliveryResult =
  | { kind: "missing" }
  | { kind: "no_channels" }
  | {
      kind: "processed";
      channels: Partial<Record<Channel, ChannelOutcome>>;
      /** Run this job again at this time (a retry, a breaker wait, or quiet hours). */
      resumeAt: Date | null;
      status: NotificationStatus | null;
    };

// A re-run is never scheduled sooner than this, so a job cannot spin in a tight loop.
const MIN_RESUME_MS = 250;

function reasonOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "Unknown error";
}

async function deliverChannel(
  deps: DeliveryDeps,
  context: DeliveryContext,
  channel: Channel,
  adapter: ChannelAdapter,
): Promise<ChannelOutcome> {
  const { store } = deps;
  const row = await store.ensureDelivery(context.notificationId, channel);
  if (row.status !== "pending") return "already_done";
  // The claim is protection layer 2: only one worker may send this delivery at a time.
  // Skipped ONLY in the negative control, to prove the proof notices when it is gone.
  if (!deps.unsafeSkipClaim) {
    const claim = await store.claim(row.id, deps.leaseMs);
    if (claim === "not_due") return "not_due";
    if (claim === "held") return "claimed_elsewhere";
  }

  // PATTERN: Circuit breaker. While open, do not call the provider at all: keep the
  // delivery pending and come back after the wait. This does not use up an attempt.
  // If the breaker cannot even be read (Redis down) it fails closed the same way.
  const breaker = deps.breakers.get(adapter.provider);
  const gate = breaker ? await breaker.acquire() : ({ allowed: true, probe: false } as const);
  if (!gate.allowed) {
    // Refused again and again: wait longer each time (doubling, capped), so a long
    // outage costs each job a few wake-ups instead of one per breaker wait.
    let retryAt = gate.retryAt;
    if (deps.maxBreakerDeferralMs !== undefined) {
      const nowMs = (deps.now?.() ?? new Date()).getTime();
      const delayMs = breakerDeferralMs(retryAt.getTime() - nowMs, row.breakerDeferrals, deps.maxBreakerDeferralMs);
      retryAt = new Date(nowMs + delayMs);
    }
    await store.deferForBreaker(row.id, retryAt);
    return gate.state === "unavailable" ? "breaker_unavailable" : "breaker_open";
  }

  const message: ChannelMessage = { userId: context.userId, ...context.payload };
  try {
    // The delivery id is the idempotency key: the same on EVERY attempt for this row,
    // including retries after a timeout (the provider may have sent before hanging).
    const result = await withTimeout(adapter.send(message, row.id), deps.sendTimeoutMs, `${adapter.provider} send`);
    // A "duplicate" answer means the provider already sent it earlier: that is a success.
    await breaker?.recordSuccess(gate);
    await store.markSent(row.id, result.providerMessageId);
    return result.duplicate ? "sent_duplicate" : "sent";
  } catch (error) {
    const breakerState = breaker ? await breaker.recordFailure(gate) : "closed";
    const failedAttempts = row.attempts + 1;
    const reason = reasonOf(error);
    const fields = { deliveryId: row.id, channel, provider: adapter.provider, attempt: failedAttempts, breakerState };

    // PATTERN: Retry. Not the last attempt: wait (exponential backoff + jitter), then try again.
    if (!isFinalAttempt(failedAttempts, deps.retry)) {
      const delayMs = retryDelayMs(failedAttempts, deps.retry, deps.random);
      await store.scheduleRetry(row.id, reason, delayMs);
      logger.warn("Delivery attempt failed, will retry", { ...fields, delayMs, ...describeError(error) });
      return "retry_scheduled";
    }
    await store.markDead(row.id, reason);
    logger.error("Delivery dead after final attempt", { ...fields, ...describeError(error) });
    return "dead";
  }
}

export async function processNotification(deps: DeliveryDeps, notificationId: string): Promise<DeliveryResult> {
  const context = await deps.store.loadContext(notificationId);
  if (!context) return { kind: "missing" };

  const now = deps.now?.() ?? new Date();
  const plan = chooseChannels(context.preferences ?? DEFAULT_PREFERENCES, now, new Set(deps.adapters.keys()));
  if (plan.unsupported.length > 0) {
    logger.warn("Channels without a provider were skipped", { notificationId, channels: plan.unsupported });
  }
  if (plan.sendNow.length === 0 && plan.deferred.length === 0) {
    await deps.store.markNoChannels(notificationId);
    return { kind: "no_channels" };
  }

  const outcomes = await Promise.all(
    plan.sendNow.map(async (channel) => {
      const adapter = deps.adapters.get(channel);
      if (!adapter) throw new Error(`No adapter for ${channel}`);
      return [channel, await deliverChannel(deps, context, channel, adapter)] as const;
    }),
  );

  // When to come back: the next retry or breaker wait, or the end of quiet hours.
  const nextDue = await deps.store.nextDueAt(notificationId);
  const candidates = [nextDue, plan.resumeAt].filter((d): d is Date => d !== null);
  const earliest = candidates.length > 0 ? Math.min(...candidates.map((d) => d.getTime())) : null;
  const resumeAt = earliest === null ? null : new Date(Math.max(earliest, now.getTime() + MIN_RESUME_MS));

  // Finished only when nothing is waiting: no pending row and no channel held by quiet hours.
  const status = resumeAt === null && plan.deferred.length === 0 ? await deps.store.settle(notificationId) : null;
  return { kind: "processed", channels: Object.fromEntries(outcomes), resumeAt, status };
}
