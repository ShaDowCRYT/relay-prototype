import { describe, expect, it } from "vitest";
import type { DeliveryJob, DeliveryPublisher } from "../src/workers/delivery-queue.js";
import {
  outboxRetryDelayMs,
  relayOnce,
  type OutboxBatch,
  type OutboxStore,
} from "../src/workers/outbox-relay.js";

type Row = {
  id: string;
  notificationId: string;
  status: "pending" | "published" | "failed";
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
};

// In-memory outbox that behaves like the Postgres one:
// - claims only pending rows that are due (nextAttemptAt <= now), soonest first
// - acts like a transaction: changes are kept only if `work` finishes (commit),
//   and dropped if it throws (rollback)
// `now` is a fake clock in milliseconds, moved forward by the tests.
class FakeOutbox implements OutboxStore {
  rows: Row[];
  now = 0;
  failMarkPublished = false;

  constructor(count: number) {
    this.rows = Array.from({ length: count }, (_, i) => ({
      id: `o${i + 1}`,
      notificationId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      status: "pending",
      attempts: 0,
      nextAttemptAt: i, // created in order: o1 first
      lastError: null,
    }));
  }

  row(id: string) {
    const found = this.rows.find((r) => r.id === id);
    if (!found) throw new Error(`no row ${id}`);
    return found;
  }

  pending() {
    return this.rows.filter((r) => r.status === "pending");
  }

  async claimPending<T>(limit: number, work: (batch: OutboxBatch) => Promise<T>): Promise<T> {
    const claimed = this.pending()
      .filter((r) => r.nextAttemptAt <= this.now)
      .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
      .slice(0, limit);
    const changes: Array<() => void> = [];
    const edit = (id: string, change: Partial<Row>) => changes.push(() => Object.assign(this.row(id), change));

    const batch: OutboxBatch = {
      rows: claimed.map((r) => ({ id: r.id, notificationId: r.notificationId, attempts: r.attempts })),
      markPublished: async (ids) => {
        if (this.failMarkPublished) throw new Error("connection lost");
        for (const id of ids) edit(id, { status: "published", attempts: this.row(id).attempts + 1 });
      },
      scheduleRetry: async (id, delayMs, reason) => {
        edit(id, { attempts: this.row(id).attempts + 1, nextAttemptAt: this.now + delayMs, lastError: reason });
      },
      markFailed: async (id, reason) => {
        edit(id, { status: "failed", attempts: this.row(id).attempts + 1, lastError: reason });
      },
    };
    const result = await work(batch);
    changes.forEach((apply) => apply());
    return result;
  }
}

class FakePublisher implements DeliveryPublisher {
  published: DeliveryJob[] = [];
  failAfter = Infinity;
  /** Notification ids that fail to publish every single time (poison). */
  poison = new Set<string>();

  async publish(job: DeliveryJob) {
    if (this.poison.has(job.notificationId)) throw new Error("Job rejected");
    if (this.published.length >= this.failAfter) throw new Error("Redis down");
    this.published.push(job);
  }
}

const OPTIONS = { limit: 100, maxAttempts: 5 };

describe("outbox relay", () => {
  it("publishes every pending row and marks it published", async () => {
    const outbox = new FakeOutbox(5);
    const publisher = new FakePublisher();
    outbox.now = 10;

    const result = await relayOnce(outbox, publisher, OPTIONS);

    expect(result).toEqual({ claimed: 5, published: 5, retried: 0, gaveUp: 0 });
    expect(publisher.published.map((j) => j.notificationId)).toEqual(outbox.rows.map((r) => r.notificationId));
    expect(outbox.pending()).toHaveLength(0);
  });

  it("claims at most the batch size", async () => {
    const outbox = new FakeOutbox(5);
    outbox.now = 10;
    const result = await relayOnce(outbox, new FakePublisher(), { ...OPTIONS, limit: 2 });
    expect(result.claimed).toBe(2);
    expect(outbox.pending()).toHaveLength(3);
  });

  it("on a publish failure: counts the attempt, saves the reason, and pushes the row back", async () => {
    const outbox = new FakeOutbox(5);
    const publisher = new FakePublisher();
    publisher.failAfter = 2;
    outbox.now = 10;

    const result = await relayOnce(outbox, publisher, OPTIONS);

    expect(result).toEqual({ claimed: 5, published: 2, retried: 1, gaveUp: 0 });
    expect(outbox.row("o3")).toMatchObject({
      status: "pending",
      attempts: 1,
      nextAttemptAt: 10 + 1000,
      lastError: "Error: Redis down",
    });
    expect(outbox.pending().map((r) => r.id)).toEqual(["o3", "o4", "o5"]);
  });

  it("never loses a row: a crash after publishing (before commit) means it is published again", async () => {
    const outbox = new FakeOutbox(3);
    const publisher = new FakePublisher();
    outbox.now = 10;
    outbox.failMarkPublished = true;

    await expect(relayOnce(outbox, publisher, OPTIONS)).rejects.toThrow("connection lost");
    // Rolled back: all three are still pending even though they reached the queue.
    expect(outbox.pending()).toHaveLength(3);

    outbox.failMarkPublished = false;
    await relayOnce(outbox, publisher, OPTIONS);

    expect(outbox.pending()).toHaveLength(0);
    // At-least-once: each notification was published twice, with the same job data.
    // BullMQ's jobId (= notification id) and the deliveries unique constraint absorb this.
    expect(publisher.published).toHaveLength(6);
    expect(new Set(publisher.published.map((j) => j.notificationId)).size).toBe(3);
  });

  it("does nothing when the outbox is empty", async () => {
    const result = await relayOnce(new FakeOutbox(0), new FakePublisher(), OPTIONS);
    expect(result).toEqual({ claimed: 0, published: 0, retried: 0, gaveUp: 0 });
  });
});

describe("poison outbox row (fails to publish every time)", () => {
  function poisonSetup() {
    const outbox = new FakeOutbox(4);
    const publisher = new FakePublisher();
    publisher.poison.add(outbox.row("o1").notificationId); // the OLDEST row is poison
    outbox.now = 10;
    return { outbox, publisher };
  }

  it("does not block the rows behind it: they are published on the next poll", async () => {
    const { outbox, publisher } = poisonSetup();

    const first = await relayOnce(outbox, publisher, OPTIONS);
    expect(first).toMatchObject({ published: 0, retried: 1 }); // o1 failed, batch stopped

    outbox.now += 1; // next poll, o1 is not due again yet
    const second = await relayOnce(outbox, publisher, OPTIONS);

    expect(second).toMatchObject({ claimed: 3, published: 3 });
    expect(outbox.pending().map((r) => r.id)).toEqual(["o1"]);
  });

  it("retries with growing delays, then gives up at maxAttempts and is never claimed again", async () => {
    const { outbox, publisher } = poisonSetup();
    const delays: number[] = [];

    for (let poll = 0; poll < 20; poll++) {
      const before = outbox.row("o1").nextAttemptAt;
      await relayOnce(outbox, publisher, OPTIONS);
      const after = outbox.row("o1");
      if (after.status === "pending" && after.nextAttemptAt !== before) delays.push(after.nextAttemptAt - outbox.now);
      outbox.now = Math.max(outbox.now + 1, after.nextAttemptAt); // jump to when it is due
    }

    const poison = outbox.row("o1");
    expect(delays).toEqual([1000, 2000, 4000, 8000]); // attempts 1-4 were retries
    expect(poison).toMatchObject({ status: "failed", attempts: 5, lastError: "Error: Job rejected" });
    expect(outbox.pending()).toHaveLength(0); // everything else went out
    expect(publisher.published).toHaveLength(3);
  });

  it("delay schedule is 1s, 2s, 4s ... capped at 60s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map(outboxRetryDelayMs)).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });
});
