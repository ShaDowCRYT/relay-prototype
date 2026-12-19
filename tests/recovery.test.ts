import { describe, expect, it } from "vitest";
import type { DeliveryJob, PublishOptions } from "../src/workers/delivery-queue.js";
import type { OutboxBatch, OutboxStore } from "../src/workers/outbox-relay.js";
import { recover } from "../src/workers/recovery.js";

class OneBatchOutbox implements OutboxStore {
  constructor(private rows: Array<{ id: string; notificationId: string; attempts: number }>) {}
  published: string[] = [];
  async claimPending<T>(limit: number, work: (batch: OutboxBatch) => Promise<T>): Promise<T> {
    const claimed = this.rows.slice(0, limit);
    return work({
      rows: claimed,
      markPublished: async (ids) => {
        this.published.push(...ids);
        this.rows = this.rows.filter((r) => !ids.includes(r.id));
      },
      scheduleRetry: async () => undefined,
      markFailed: async () => undefined,
    });
  }
}

describe("recovery (startup and timer)", () => {
  it("publishes pending outbox rows and re-queues stuck deliveries with fresh job ids", async () => {
    const outbox = new OneBatchOutbox([
      { id: "o1", notificationId: "00000000-0000-4000-8000-000000000001", attempts: 0 },
      { id: "o2", notificationId: "00000000-0000-4000-8000-000000000002", attempts: 0 },
    ]);
    const published: Array<{ job: DeliveryJob; options?: PublishOptions }> = [];
    let askedStuckMs = 0;

    const result = await recover({
      outbox,
      outboxOptions: { limit: 100, maxAttempts: 20 },
      stuck: {
        findStuckNotificationIds: async (stuckMs) => {
          askedStuckMs = stuckMs;
          return ["00000000-0000-4000-8000-000000000009"];
        },
      },
      publisher: { publish: async (job, options) => void published.push({ job, options }) },
      stuckMs: 60_000,
    });

    expect(result).toEqual({ outboxPublished: 2, stuckRequeued: 1 });
    expect(outbox.published).toEqual(["o1", "o2"]);
    expect(askedStuckMs).toBe(60_000);
    // Outbox rows keep the normal job id (= notification id); stuck ones get a fresh one.
    expect(published.map((p) => p.options?.jobId ?? p.job.notificationId)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      expect.stringMatching(/^00000000-0000-4000-8000-000000000009-recover-/),
    ]);
  });

  it("does nothing when there is nothing to recover", async () => {
    const result = await recover({
      outbox: new OneBatchOutbox([]),
      outboxOptions: { limit: 100, maxAttempts: 20 },
      stuck: { findStuckNotificationIds: async () => [] },
      publisher: { publish: async () => undefined },
      stuckMs: 60_000,
    });
    expect(result).toEqual({ outboxPublished: 0, stuckRequeued: 0 });
  });
});
