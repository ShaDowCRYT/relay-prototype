// PATTERN: Outbox (the relay half).
// The API saves each notification together with an outbox row in one transaction.
// This relay moves outbox rows onto the BullMQ queue:
//   1. claim a batch of pending rows that are due (locked, so two relays never take the same rows)
//   2. publish one job per row
//   3. mark the published rows as published, then commit
// A crash at any point leaves unpublished rows "pending", so they are picked up again.
// A crash AFTER publishing but BEFORE the commit means the row is published twice.
// That is on purpose: at-least-once is the price of never losing a notification.
// Duplicates are stopped later (BullMQ jobId, then the deliveries unique constraint).
//
// Poison rows: a row that fails to publish is pushed back (next_attempt_at grows each
// time), so rows behind it are not blocked. After maxAttempts it is marked failed.

import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import type { DeliveryPublisher } from "./delivery-queue.js";

export type OutboxRow = { id: string; notificationId: string; attempts: number };

/** Work done on one claimed batch, inside one database transaction. */
export interface OutboxBatch {
  rows: readonly OutboxRow[];
  markPublished(outboxIds: readonly string[]): Promise<void>;
  /** Count the attempt and push the row back by `delayMs`. */
  scheduleRetry(outboxId: string, delayMs: number, reason: string): Promise<void>;
  /** Count the attempt and give up: the row is no longer claimed. */
  markFailed(outboxId: string, reason: string): Promise<void>;
}

export interface OutboxStore {
  /** Claims up to `limit` due pending rows, runs `work`, then commits. Rolls back if `work` throws. */
  claimPending<T>(limit: number, work: (batch: OutboxBatch) => Promise<T>): Promise<T>;
}

export type RelayOptions = {
  limit: number;
  /** Total publish attempts before a row is marked failed. */
  maxAttempts: number;
};

export type RelayResult = { claimed: number; published: number; retried: number; gaveUp: number };

const BASE_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

/** Delay before the next try after `attempts` failures: 1s, 2s, 4s ... capped at 60s. */
export function outboxRetryDelayMs(attempts: number): number {
  return Math.min(BASE_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
}

// Short, safe reason for the database: the error name and message only, cut to 500 chars.
function reasonOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "Unknown error";
}

export async function relayOnce(
  store: OutboxStore,
  publisher: DeliveryPublisher,
  options: RelayOptions,
): Promise<RelayResult> {
  return store.claimPending(options.limit, async (batch) => {
    const published: string[] = [];
    let retried = 0;
    let gaveUp = 0;

    for (const row of batch.rows) {
      try {
        await publisher.publish({ notificationId: row.notificationId });
        published.push(row.id);
      } catch (error) {
        const attempts = row.attempts + 1;
        const reason = reasonOf(error);
        if (attempts >= options.maxAttempts) {
          await batch.markFailed(row.id, reason);
          gaveUp += 1;
          logger.error("Outbox row gave up", { outboxId: row.id, attempts, ...describeError(error) });
        } else {
          await batch.scheduleRetry(row.id, outboxRetryDelayMs(attempts), reason);
          retried += 1;
          logger.warn("Outbox publish failed, will retry", { outboxId: row.id, attempts, ...describeError(error) });
        }
        // Stop this batch: if Redis is down, every other row would fail too (and each
        // try can wait up to the publish timeout). The failed row was pushed back, so
        // the next poll starts with the rows behind it instead of this one.
        break;
      }
    }

    // PATTERN: Outbox. Mark only AFTER the publish succeeded. Marking first would
    // risk a row marked "published" that never reached the queue (a lost notification).
    if (published.length > 0) await batch.markPublished(published);

    return { claimed: batch.rows.length, published: published.length, retried, gaveUp };
  });
}
