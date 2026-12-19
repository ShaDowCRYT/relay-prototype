import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { z } from "zod";
import { withTimeout } from "../lib/timeout.js";

export const DELIVERY_QUEUE = "relay-deliveries";
export const DELIVERY_JOB = "deliver-notification";

/** Every delivery job payload is validated with this before use (rule 2). */
export const deliveryJobSchema = z.object({ notificationId: z.uuid() }).strict();
export type DeliveryJob = z.infer<typeof deliveryJobSchema>;

export type PublishOptions = {
  /** Defaults to the notification id. Pass a new one to force a fresh job (retry, recovery). */
  jobId?: string;
};

export interface DeliveryPublisher {
  publish(job: DeliveryJob, options?: PublishOptions): Promise<void>;
}

// If Redis is down, fail this publish quickly instead of waiting forever,
// so the outbox row simply stays pending and is retried on the next poll.
const PUBLISH_TIMEOUT_MS = 5000;

// How long finished jobs stay in Redis. BullMQ's default is to keep them forever,
// which grows Redis without limit. While a finished job is still kept, adding the
// same jobId again is ignored. After it is removed, the same id CAN be added again,
// so the jobId check is only a short-term filter. The real safety net against a
// second send is the database: deliveries UNIQUE (notification_id, channel).
// BullMQ removes old jobs lazily: only when another job finishes after they expire.
export const JOB_RETENTION = {
  removeOnComplete: { age: 24 * 60 * 60, count: 100_000 }, // 1 day, at most 100k jobs
  removeOnFail: { age: 7 * 24 * 60 * 60, count: 100_000 }, // 7 days, for inspection
} as const;

// If processing a job THROWS (the database or Redis is unreachable, not a provider
// failure: those are handled inside the job), BullMQ tries the job again with growing
// waits: 1 s, 2 s, 4 s ... about 17 minutes over 10 attempts. With BullMQ's default of
// one attempt, a short database outage failed jobs for good.
export const JOB_RETRY = { attempts: 10, backoff: { type: "exponential", delay: 1000 } } as const;

export class BullMqDeliveryPublisher implements DeliveryPublisher {
  private readonly connection: Redis;
  private readonly queue: Queue;

  constructor(redisUrl: string) {
    // enableOfflineQueue: false makes commands fail at once while disconnected,
    // instead of piling up in memory until Redis comes back.
    this.connection = new Redis(redisUrl, { maxRetriesPerRequest: null, enableOfflineQueue: false });
    this.queue = new Queue(DELIVERY_QUEUE, { connection: this.connection });
  }

  async publish(job: DeliveryJob, options: PublishOptions = {}): Promise<void> {
    const data = deliveryJobSchema.parse(job);
    // jobId = notification id: if the same notification is published twice (for example
    // after a crash), BullMQ ignores the second add while the first job is still kept.
    await withTimeout(
      this.queue.add(DELIVERY_JOB, data, { jobId: options.jobId ?? data.notificationId, ...JOB_RETENTION, ...JOB_RETRY }),
      PUBLISH_TIMEOUT_MS,
      "Publishing delivery job",
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
    this.connection.disconnect();
  }
}
