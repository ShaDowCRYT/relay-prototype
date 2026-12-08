// Recovery: runs when the delivery worker starts, then every few minutes.
// Catches work that fell through the cracks, for example after a crash:
//   1. outbox rows still pending: publish them now (even if the outbox relay is not running)
//   2. deliveries still pending long after their next try was due, with no live claim:
//      their job was lost (worker died, publish failed). Queue a fresh job.
// Re-queuing something that was not really lost is harmless: the claim and the
// provider idempotency key stop any second send.

import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger.js";
import type { DeliveryPublisher } from "./delivery-queue.js";
import { relayOnce, type OutboxStore, type RelayOptions } from "./outbox-relay.js";

export interface StuckDeliveryFinder {
  /** Notifications with a pending delivery overdue by more than `stuckMs` and no live claim. */
  findStuckNotificationIds(stuckMs: number, limit: number): Promise<string[]>;
}

export type RecoveryDeps = {
  outbox: OutboxStore;
  outboxOptions: RelayOptions;
  stuck: StuckDeliveryFinder;
  publisher: DeliveryPublisher;
  stuckMs: number;
  /** Most stuck notifications re-queued per run. */
  batchLimit?: number;
};

export type RecoveryResult = { outboxPublished: number; stuckRequeued: number };

// Stops one recovery run from looping for ever if the outbox keeps filling up.
const MAX_OUTBOX_BATCHES = 50;

export async function recover(deps: RecoveryDeps): Promise<RecoveryResult> {
  let outboxPublished = 0;
  for (let i = 0; i < MAX_OUTBOX_BATCHES; i++) {
    const result = await relayOnce(deps.outbox, deps.publisher, deps.outboxOptions);
    outboxPublished += result.published;
    if (result.claimed < deps.outboxOptions.limit || result.retried + result.gaveUp > 0) break;
  }

  const ids = await deps.stuck.findStuckNotificationIds(deps.stuckMs, deps.batchLimit ?? 500);
  for (const notificationId of ids) {
    // A new job id, so BullMQ does not ignore it as a copy of the lost original.
    await deps.publisher.publish({ notificationId }, { jobId: `${notificationId}-recover-${randomUUID()}` });
  }

  if (outboxPublished > 0 || ids.length > 0) {
    logger.info("Recovery re-queued work", { outboxPublished, stuckRequeued: ids.length });
  }
  return { outboxPublished, stuckRequeued: ids.length };
}
