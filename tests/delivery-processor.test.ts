import { describe, expect, it } from "vitest";
import { ProviderError, type ChannelAdapter, type ChannelMessage, type SendResult } from "../src/adapters/channel-adapter.js";
import { createFakeEmail, createFakePush } from "../src/adapters/fake-provider.js";
import { DEFAULT_PREFERENCES, type Channel, type UserPreferences } from "../src/domain/channel-strategy.js";
import { CircuitBreaker } from "../src/domain/circuit-breaker.js";
import { processNotification, type DeliveryDeps } from "../src/workers/delivery-processor.js";
import { MemoryBreakerStore, MemoryCallLog, MemoryDeliveryStore } from "./fakes/memory-delivery.js";

const NOON_UTC = new Date("2026-12-08T12:00:00Z");
type Step = "ok" | "fail" | "hang" | "dup";

// A provider that follows a script, one step per call, and remembers every key it got.
class ScriptedAdapter implements ChannelAdapter {
  keys: string[] = [];
  constructor(
    readonly channel: Channel,
    readonly provider: string,
    private readonly script: Step[],
  ) {}
  async send(_message: ChannelMessage, key: string): Promise<SendResult> {
    this.keys.push(key);
    const step = this.script[Math.min(this.keys.length - 1, this.script.length - 1)];
    if (step === "fail") throw new ProviderError(this.provider, "rejected");
    if (step === "hang") return new Promise<SendResult>(() => undefined);
    return { providerMessageId: `${this.provider}-msg`, duplicate: step === "dup" };
  }
}

function setup(options: { push?: Step[]; email?: Step[]; preferences?: UserPreferences | null; threshold?: number } = {}) {
  const store = new MemoryDeliveryStore(NOON_UTC);
  const breakerStore = new MemoryBreakerStore(() => store.clock);
  const push = new ScriptedAdapter("push", "fake-push", options.push ?? ["ok"]);
  const email = new ScriptedAdapter("email", "fake-email", options.email ?? ["ok"]);
  const breakerOptions = { failureThreshold: options.threshold ?? 100, openMs: 10_000, probeTtlMs: 4000, storeTimeoutMs: 200, unavailableRetryMs: 5000 };
  store.contexts.set("n1", {
    notificationId: "n1",
    userId: "user-0001",
    payload: { title: "Hi", body: "Hello" },
    preferences: options.preferences === undefined ? DEFAULT_PREFERENCES : options.preferences,
  });
  const deps: DeliveryDeps = {
    store,
    adapters: new Map<Channel, ChannelAdapter>([["push", push], ["email", email]]),
    breakers: new Map([
      ["fake-push", new CircuitBreaker("fake-push", breakerStore, breakerOptions, () => store.clock)],
      ["fake-email", new CircuitBreaker("fake-email", breakerStore, breakerOptions, () => store.clock)],
    ]),
    retry: { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 30_000, jitterRatio: 0.2 },
    sendTimeoutMs: 20,
    leaseMs: 15_000,
    now: store.now,
    random: () => 0.5, // no jitter, so the waits are exactly 1s, 2s, 4s, 8s
  };
  /** Runs the job, then keeps re-running it at its resumeAt (like BullMQ's delayed set) until it finishes. */
  async function runToEnd(maxRuns = 20) {
    const results = [];
    for (let i = 0; i < maxRuns; i++) {
      const result = await processNotification(deps, "n1");
      results.push(result);
      if (result.kind !== "processed" || result.resumeAt === null) break;
      store.clock = result.resumeAt.getTime();
    }
    return results;
  }
  return { store, deps, push, email, breakerStore, runToEnd };
}

describe("processNotification: delivery", () => {
  it("delivers on every chosen channel and marks the notification delivered", async () => {
    const { store, deps } = setup();
    expect(await processNotification(deps, "n1")).toMatchObject({
      kind: "processed",
      channels: { push: "sent", email: "sent" },
      resumeAt: null,
      status: "delivered",
    });
    expect(store.deliveries.map((d) => [d.channel, d.status, d.attempts])).toEqual([["push", "sent", 1], ["email", "sent", 1]]);
  });

  it("running a finished notification again changes nothing and calls no provider", async () => {
    const { store, deps, push } = setup();
    await processNotification(deps, "n1");
    expect(await processNotification(deps, "n1")).toMatchObject({ channels: { push: "already_done", email: "already_done" } });
    expect(store.deliveries).toHaveLength(2);
    expect(push.keys).toHaveLength(1);
  });

  it("marks no_channels when the user turned everything off", async () => {
    const { store, deps } = setup({ preferences: { ...DEFAULT_PREFERENCES, push: false, email: false } });
    expect(await processNotification(deps, "n1")).toEqual({ kind: "no_channels" });
    expect(store.statuses.get("n1")).toBe("no_channels");
  });

  it("uses default preferences (push + email) when the user has no preferences row", async () => {
    const { store, deps } = setup({ preferences: null });
    await processNotification(deps, "n1");
    expect(store.deliveries.map((d) => d.channel).sort()).toEqual(["email", "push"]);
  });

  it("during quiet hours: sends email now and resumes at the end of quiet hours for push", async () => {
    const quiet = { ...DEFAULT_PREFERENCES, quietHoursStart: "11:00", quietHoursEnd: "13:00" };
    const { store, deps } = setup({ preferences: quiet });
    expect(await processNotification(deps, "n1")).toEqual({
      kind: "processed",
      channels: { email: "sent" },
      resumeAt: new Date("2026-12-08T13:00:00Z"),
      status: null,
    });
    store.clock = new Date("2026-12-08T13:00:00Z").getTime();
    expect(await processNotification(deps, "n1")).toMatchObject({
      channels: { push: "sent", email: "already_done" },
      status: "delivered",
    });
  });

  it("returns missing for an unknown notification", async () => {
    const { deps } = setup();
    expect(await processNotification(deps, "nope")).toEqual({ kind: "missing" });
  });
});

describe("processNotification: retry (PATTERN: Retry)", () => {
  it("a failed send stays pending, counts the attempt, and comes back after ~1s", async () => {
    const { store, deps } = setup({ push: ["fail", "ok"] });
    const result = await processNotification(deps, "n1");
    expect(result).toMatchObject({ channels: { push: "retry_scheduled", email: "sent" }, status: null });
    expect(result.kind === "processed" && result.resumeAt?.getTime()).toBe(NOON_UTC.getTime() + 1000);
    expect(store.deliveries[0]).toMatchObject({ status: "pending", attempts: 1, lastError: "ProviderError: fake-push: rejected" });
  });

  it("waits 1s, 2s, 4s, 8s between attempts, then succeeds on the 5th", async () => {
    const { store, runToEnd } = setup({ push: ["fail", "fail", "fail", "fail", "ok"] });
    const results = await runToEnd();
    // Each run happens at the previous run's resumeAt; the first at noon.
    const resumes = results.map((r) => (r.kind === "processed" && r.resumeAt ? r.resumeAt.getTime() : null));
    const starts = [NOON_UTC.getTime(), ...resumes.slice(0, -1)];
    const waits = resumes.slice(0, -1).map((at, i) => (at ?? 0) - (starts[i] ?? 0));
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
    expect(store.deliveries[0]).toMatchObject({ status: "sent", attempts: 5 });
    expect(results.at(-1)).toMatchObject({ status: "delivered" });
  });

  it("after the 5th failure: dead, a dead letter is written, and the notification settles", async () => {
    const { store, runToEnd } = setup({ push: ["fail"] });
    const results = await runToEnd();
    expect(store.deliveries[0]).toMatchObject({ channel: "push", status: "dead", attempts: 5 });
    expect(store.deadLetters).toEqual([{ deliveryId: store.deliveries[0]?.id, reason: "ProviderError: fake-push: rejected" }]);
    expect(results.at(-1)).toMatchObject({ channels: { push: "dead" }, resumeAt: null, status: "partially_delivered" });
  });

  it("both channels dead -> notification failed", async () => {
    const { runToEnd } = setup({ push: ["fail"], email: ["fail"] });
    expect((await runToEnd()).at(-1)).toMatchObject({ status: "failed" });
  });

  it("a timeout is retried with the SAME idempotency key (the delivery id)", async () => {
    const { store, push, runToEnd } = setup({ push: ["hang", "ok"] });
    await runToEnd();
    expect(push.keys).toEqual([store.deliveries[0]?.id, store.deliveries[0]?.id]);
    expect(store.deliveries[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("a 'duplicate' answer counts as success: the delivery is sent, not retried", async () => {
    const { store, deps } = setup({ push: ["dup"] });
    expect(await processNotification(deps, "n1")).toMatchObject({ channels: { push: "sent_duplicate" }, status: "delivered" });
    expect(store.deliveries[0]).toMatchObject({ status: "sent", providerMessageId: "fake-push-msg" });
  });
});

describe("processNotification: circuit breaker (PATTERN: Circuit breaker)", () => {
  it("opens after N failures in a row; while open the provider is NOT called and the delivery stays pending", async () => {
    const { store, deps, push, breakerStore } = setup({ push: ["fail"], threshold: 1 });
    await processNotification(deps, "n1"); // attempt 1 fails -> breaker opens
    expect((await breakerStore.get("fake-push")).state).toBe("open");

    store.clock += 1000; // retry is due, but the breaker is still open
    const result = await processNotification(deps, "n1");
    expect(result).toMatchObject({ channels: { push: "breaker_open" } });
    expect(push.keys).toHaveLength(1); // no new call
    expect(store.deliveries[0]).toMatchObject({ status: "pending", attempts: 1 }); // no attempt used
    expect(store.deliveries[0]?.nextAttemptAt).toBe(NOON_UTC.getTime() + 10_000); // after the wait
    expect(result.kind === "processed" && result.resumeAt?.getTime()).toBe(NOON_UTC.getTime() + 10_000);
  });

  it("after the wait one test call goes through; success closes the breaker and the delivery is sent", async () => {
    const { store, deps, push, breakerStore } = setup({ push: ["fail", "ok"], threshold: 1 });
    await processNotification(deps, "n1");
    store.clock = NOON_UTC.getTime() + 10_000;
    expect(await processNotification(deps, "n1")).toMatchObject({ channels: { push: "sent" }, status: "delivered" });
    expect((await breakerStore.get("fake-push")).state).toBe("closed");
    expect(push.keys).toHaveLength(2);
  });

  it("an open push breaker does not stop email", async () => {
    const { deps, breakerStore } = setup({ push: ["fail"], threshold: 1 });
    await processNotification(deps, "n1");
    expect((await breakerStore.get("fake-push")).state).toBe("open");
    expect((await breakerStore.get("fake-email")).state).toBe("closed");
  });

  it("Redis down (breaker state unreadable): fails closed, no provider call, no attempt used, retry later", async () => {
    const { store, deps, push, email, breakerStore } = setup();
    breakerStore.get = async () => {
      throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
    };
    const result = await processNotification(deps, "n1");
    expect(result).toMatchObject({ channels: { push: "breaker_unavailable", email: "breaker_unavailable" }, status: null });
    expect(push.keys).toHaveLength(0);
    expect(email.keys).toHaveLength(0);
    expect(store.deliveries.map((d) => [d.status, d.attempts])).toEqual([["pending", 0], ["pending", 0]]);
    expect(result.kind === "processed" && result.resumeAt?.getTime()).toBe(NOON_UTC.getTime() + 5000);
  });
});

describe("processNotification: growing breaker wait", () => {
  it("each refusal in a row doubles the wait (5 s, 10 s, 20 s, 40 s cap); a real send resets the count", async () => {
    const { store, deps, push, email, breakerStore } = setup({ email: ["ok"], preferences: { ...DEFAULT_PREFERENCES, push: false } });
    deps.maxBreakerDeferralMs = 40_000;
    const realGet = breakerStore.get.bind(breakerStore);
    breakerStore.get = async () => {
      throw new Error("Redis down");
    };
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const before = store.clock;
      const result = await processNotification(deps, "n1");
      expect(result).toMatchObject({ channels: { email: "breaker_unavailable" } });
      if (result.kind !== "processed" || result.resumeAt === null) throw new Error("expected a resume time");
      waits.push(result.resumeAt.getTime() - before);
      store.clock = result.resumeAt.getTime();
    }
    expect(waits).toEqual([5000, 10_000, 20_000, 40_000, 40_000]);
    expect(store.deliveries[0]).toMatchObject({ status: "pending", attempts: 0, breakerDeferrals: 5 });

    breakerStore.get = realGet; // Redis is back
    expect(await processNotification(deps, "n1")).toMatchObject({ channels: { email: "sent" }, status: "delivered" });
    expect(store.deliveries[0]).toMatchObject({ status: "sent", attempts: 1, breakerDeferrals: 0 });
    expect(email.keys).toHaveLength(1);
    expect(push.keys).toHaveLength(0);
  });

  it("a failed provider call also resets the count, so the next refusal starts from the breaker's own wait", async () => {
    const { store, deps, breakerStore } = setup({ email: ["fail", "ok"], preferences: { ...DEFAULT_PREFERENCES, push: false } });
    deps.maxBreakerDeferralMs = 40_000;
    const realGet = breakerStore.get.bind(breakerStore);
    breakerStore.get = async () => {
      throw new Error("Redis down");
    };
    await processNotification(deps, "n1");
    store.clock += 5000;
    await processNotification(deps, "n1");
    expect(store.deliveries[0]?.breakerDeferrals).toBe(2);

    breakerStore.get = realGet;
    store.clock += 10_000;
    expect(await processNotification(deps, "n1")).toMatchObject({ channels: { email: "retry_scheduled" } });
    expect(store.deliveries[0]).toMatchObject({ attempts: 1, breakerDeferrals: 0 });

    breakerStore.get = async () => {
      throw new Error("Redis down");
    };
    store.clock += 1000;
    const result = await processNotification(deps, "n1");
    expect(result.kind === "processed" && result.resumeAt ? result.resumeAt.getTime() - store.clock : 0).toBe(5000);
  });

  it("without maxBreakerDeferralMs the wait stays the breaker's own (the old behaviour)", async () => {
    const { store, deps, breakerStore } = setup({ preferences: { ...DEFAULT_PREFERENCES, push: false } });
    breakerStore.get = async () => {
      throw new Error("Redis down");
    };
    for (let i = 0; i < 3; i++) {
      const result = await processNotification(deps, "n1");
      expect(result.kind === "processed" && result.resumeAt ? result.resumeAt.getTime() - store.clock : 0).toBe(5000);
      store.clock += 5000;
    }
  });
});

describe("processNotification: no second real send", () => {
  it("two workers racing on the same notification: one sends, the other is refused by the claim", async () => {
    const { store, deps, push } = setup();
    await Promise.all([processNotification(deps, "n1"), processNotification(deps, "n1")]);
    expect(store.deliveries).toHaveLength(2);
    expect(push.keys).toHaveLength(1);
  });

  it("negative control: with the claim skipped, the same race calls the provider TWICE (one row still)", async () => {
    const { store, deps, push } = setup();
    const unsafe = { ...deps, unsafeSkipClaim: true };
    await Promise.all([processNotification(unsafe, "n1"), processNotification(unsafe, "n1")]);
    expect(store.deliveries).toHaveLength(2); // the database's one-row-per-channel rule still holds
    expect(push.keys).toHaveLength(2); // but nothing stopped the second call
  });

  it("worker died after the provider sent: after the lease runs out, the retry gets 'duplicate', not a second send", async () => {
    const store = new MemoryDeliveryStore(NOON_UTC);
    const log = new MemoryCallLog();
    const fake = { log, failRate: 0, timeoutRate: 0, latencyMs: 0, wait: async () => undefined };
    const { deps } = setup();
    const crashDeps: DeliveryDeps = {
      ...deps,
      store,
      now: store.now,
      adapters: new Map<Channel, ChannelAdapter>([["push", createFakePush(fake)], ["email", createFakeEmail(fake)]]),
    };
    store.contexts.set("n1", { notificationId: "n1", userId: "u", payload: { title: "t", body: "b" }, preferences: DEFAULT_PREFERENCES });

    // The crash: claim, provider sends, worker dies before markSent.
    const row = await store.ensureDelivery("n1", "push");
    await store.claim(row.id, deps.leaseMs);
    await crashDeps.adapters.get("push")?.send({ userId: "u", title: "t", body: "b" }, row.id);

    // While the dead worker's lease is live, nobody may take over.
    expect(await processNotification(crashDeps, "n1")).toMatchObject({ channels: { push: "claimed_elsewhere" } });

    store.clock += deps.leaseMs + 1; // the lease runs out
    expect(await processNotification(crashDeps, "n1")).toMatchObject({
      channels: { push: "sent_duplicate", email: "already_done" },
      status: "delivered",
    });
    expect(store.row(row.id).status).toBe("sent");
    expect(log.successes(row.id)).toBe(1); // ONE real send
    expect(log.calls.filter((c) => c.idempotencyKey === row.id).map((c) => c.outcome)).toEqual(["success", "duplicate"]);
  });
});
