// Delivers one notification: choose channels, then for each channel claim the
// delivery row, call the provider, and record the result.
//
// How a second send is prevented (honest version): exactly-once delivery to an
// outside provider is impossible, because a worker can die after the provider sent
// the message but before we saved "sent". So the design is:
//   1. deliveries UNIQUE (notification_id, channel): never two rows for one channel
//   2. a claim (lease): only one worker at a time may send a delivery
//   3. the delivery id goes to the provider as its idempotency key, so a retry after
//      a crash is answered "already sent" instead of sending again
// That is at-least-once CALLS, but at most one real send per delivery.
//
// Phase 3a: no retries. A failed send is marked "failed" with its error.

import type { ChannelAdapter, ChannelMessage } from "../adapters/channel-adapter.js";
import {
  chooseChannels,
  DEFAULT_PREFERENCES,
  type Channel,
  type UserPreferences,
} from "../domain/channel-strategy.js";
import type { NotificationPayload, NotificationStatus } from "../domain/notifications.js";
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

export type DeliveryRow = { id: string; status: "pending" | "sent" | "failed" | "dead" };

export interface DeliveryStore {
  loadContext(notificationId: string): Promise<DeliveryContext | null>;
  /** Creates the (notification, channel) row if missing, and returns it. Never makes a second one. */
  ensureDelivery(notificationId: string, channel: Channel): Promise<DeliveryRow>;
  /** Takes the lease if the row is pending and nobody holds a live claim. True if we got it. */
  claim(deliveryId: string, leaseMs: number): Promise<boolean>;
  markSent(deliveryId: string, providerMessageId: string): Promise<void>;
  markFailed(deliveryId: string, reason: string): Promise<void>;
  markNoChannels(notificationId: string): Promise<void>;
  /** Sets delivered / partially_delivered / failed once no delivery is pending. */
  settle(notificationId: string): Promise<NotificationStatus | null>;
}

export type DeliveryDeps = {
  store: DeliveryStore;
  adapters: ReadonlyMap<Channel, ChannelAdapter>;
  sendTimeoutMs: number;
  leaseMs: number;
  now?: () => Date;
};

export type ChannelOutcome = "sent" | "sent_duplicate" | "failed" | "already_done" | "claimed_elsewhere";

export type DeliveryResult =
  | { kind: "missing" }
  | { kind: "no_channels" }
  | {
      kind: "processed";
      channels: Partial<Record<Channel, ChannelOutcome>>;
      /** Set when quiet hours held some channels back: run this job again at this time. */
      resumeAt: Date | null;
      status: NotificationStatus | null;
    };

function reasonOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "Unknown error";
}

async function deliverChannel(
  deps: DeliveryDeps,
  context: DeliveryContext,
  channel: Channel,
  adapter: ChannelAdapter,
): Promise<ChannelOutcome> {
  const row = await deps.store.ensureDelivery(context.notificationId, channel);
  if (row.status !== "pending") {
    return "already_done";
  }
  if (!(await deps.store.claim(row.id, deps.leaseMs))) {
    return "claimed_elsewhere";
  }

  const message: ChannelMessage = { userId: context.userId, ...context.payload };
  try {
    // The delivery id is the idempotency key: the same on every attempt for this row.
    const result = await withTimeout(adapter.send(message, row.id), deps.sendTimeoutMs, `${adapter.provider} send`);
    await deps.store.markSent(row.id, result.providerMessageId);
    return result.duplicate ? "sent_duplicate" : "sent";
  } catch (error) {
    await deps.store.markFailed(row.id, reasonOf(error));
    logger.warn("Delivery failed", { deliveryId: row.id, channel, provider: adapter.provider, ...describeError(error) });
    return "failed";
  }
}

export async function processNotification(deps: DeliveryDeps, notificationId: string): Promise<DeliveryResult> {
  const context = await deps.store.loadContext(notificationId);
  if (!context) {
    return { kind: "missing" };
  }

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

  // While channels are deferred the notification is not finished, so do not settle yet.
  const status = plan.deferred.length > 0 ? null : await deps.store.settle(notificationId);
  return { kind: "processed", channels: Object.fromEntries(outcomes), resumeAt: plan.resumeAt, status };
}
