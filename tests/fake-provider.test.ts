import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/adapters/channel-adapter.js";
import { createFakeEmail, createFakePush } from "../src/adapters/fake-provider.js";
import { MemoryCallLog } from "./fakes/memory-delivery.js";

const message = { userId: "user-0001", title: "Hi", body: "Hello" };
const noWait = async () => undefined;

function provider(roll: number, log = new MemoryCallLog()) {
  return {
    log,
    push: createFakePush({ log, failRate: 0.3, timeoutRate: 0.05, latencyMs: 100, random: () => roll, wait: noWait }),
  };
}

describe("FakeProvider (Adapter)", () => {
  it("sends and records one success with a message id", async () => {
    const { log, push } = provider(0.9);
    const result = await push.send(message, "delivery-1");
    expect(result.duplicate).toBe(false);
    expect(result.providerMessageId).toMatch(/^fake-push-/);
    expect(log.calls).toEqual([
      expect.objectContaining({ outcome: "success", idempotencyKey: "delivery-1", providerMessageId: result.providerMessageId }),
    ]);
  });

  it("fails at the configured rate and records the failure", async () => {
    const { log, push } = provider(0.2); // 0.05 <= 0.2 < 0.35 -> failure
    await expect(push.send(message, "delivery-1")).rejects.toBeInstanceOf(ProviderError);
    expect(log.calls.map((c) => c.outcome)).toEqual(["failure"]);
  });

  it("sometimes hangs (timeout) and records it", async () => {
    const { log, push } = provider(0.01); // < 0.05 -> timeout
    await expect(push.send(message, "delivery-1")).rejects.toThrow("no answer");
    expect(log.calls.map((c) => c.outcome)).toEqual(["timeout"]);
  });

  it("never sends twice for the same idempotency key: the second call is a duplicate", async () => {
    const { log, push } = provider(0.9);
    const first = await push.send(message, "delivery-1");
    const second = await push.send(message, "delivery-1");
    expect(second).toEqual({ providerMessageId: first.providerMessageId, duplicate: true });
    expect(log.successes("delivery-1")).toBe(1);
    expect(log.calls.map((c) => c.outcome)).toEqual(["success", "duplicate"]);
  });

  it("push and email are separate providers: the same key can succeed once on each", async () => {
    const log = new MemoryCallLog();
    const options = { log, failRate: 0, timeoutRate: 0, latencyMs: 0, random: () => 0.9, wait: noWait };
    await createFakePush(options).send(message, "k");
    await createFakeEmail(options).send(message, "k");
    expect(log.calls.map((c) => c.provider)).toEqual(["fake-push", "fake-email"]);
  });
});

describe("FakeProvider with ignoreIdempotencyKey (negative control)", () => {
  it("sends AGAIN for a key it has already sent: two real sends, never 'duplicate'", async () => {
    const log = new MemoryCallLog();
    const push = createFakePush({ log, failRate: 0, timeoutRate: 0, latencyMs: 0, random: () => 0.9, wait: noWait, ignoreIdempotencyKey: true });
    const first = await push.send(message, "delivery-1");
    const second = await push.send(message, "delivery-1");
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(false);
    expect(second.providerMessageId).not.toBe(first.providerMessageId);
    // Counted by delivery id, the two real sends are visible.
    expect(log.calls.filter((c) => c.deliveryId === "delivery-1" && c.outcome === "success")).toHaveLength(2);
  });

  it("without the flag the same two calls give one send and one duplicate (unchanged behaviour)", async () => {
    const log = new MemoryCallLog();
    const push = createFakePush({ log, failRate: 0, timeoutRate: 0, latencyMs: 0, random: () => 0.9, wait: noWait });
    await push.send(message, "delivery-1");
    expect((await push.send(message, "delivery-1")).duplicate).toBe(true);
    expect(log.successes("delivery-1")).toBe(1);
  });
});
