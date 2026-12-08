import { describe, expect, it } from "vitest";
import { deliveryJobSchema } from "../src/workers/delivery-queue.js";
import { TimeoutError, withTimeout } from "../src/lib/timeout.js";

describe("withTimeout", () => {
  it("returns the value when the promise is fast enough", async () => {
    await expect(withTimeout(Promise.resolve(7), 100, "fast")).resolves.toBe(7);
  });

  it("rejects with TimeoutError when the promise is too slow", async () => {
    const never = new Promise<never>(() => undefined);
    await expect(withTimeout(never, 20, "slow call")).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe("deliveryJobSchema", () => {
  it("accepts a notification id and rejects anything else", () => {
    expect(deliveryJobSchema.safeParse({ notificationId: "00000000-0000-4000-8000-000000000001" }).success).toBe(true);
    expect(deliveryJobSchema.safeParse({ notificationId: "nope" }).success).toBe(false);
    expect(
      deliveryJobSchema.safeParse({ notificationId: "00000000-0000-4000-8000-000000000001", extra: 1 }).success,
    ).toBe(false);
  });
});
