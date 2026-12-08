import { describe, expect, it } from "vitest";
import { CircuitBreaker, type BreakerStore } from "../src/domain/circuit-breaker.js";
import { isFinalAttempt, retryDelayMs, type RetryPolicy } from "../src/domain/retry-policy.js";
import { MemoryBreakerStore } from "./fakes/memory-delivery.js";

const POLICY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 30_000, jitterRatio: 0.2 };

describe("retry backoff timing (PATTERN: Retry)", () => {
  it("doubles each time: 1s, 2s, 4s, 8s with no jitter (random = 0.5)", () => {
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n, POLICY, () => 0.5))).toEqual([1000, 2000, 4000, 8000]);
  });

  it("jitter moves each wait by at most 20% either way", () => {
    expect(retryDelayMs(3, POLICY, () => 0)).toBe(3200); // 4000 - 20%
    expect(retryDelayMs(3, POLICY, () => 1)).toBe(4800); // 4000 + 20%
  });

  it("never waits longer than maxDelayMs (before jitter)", () => {
    expect(retryDelayMs(20, POLICY, () => 0.5)).toBe(30_000);
  });

  it("the 5th failure is final; the 4th is not", () => {
    expect(isFinalAttempt(4, POLICY)).toBe(false);
    expect(isFinalAttempt(5, POLICY)).toBe(true);
  });
});

describe("circuit breaker state machine (PATTERN: Circuit breaker)", () => {
  function setup() {
    let now = 1_000_000;
    const store = new MemoryBreakerStore(() => now);
    const breaker = new CircuitBreaker("fake-push", store, { failureThreshold: 3, openMs: 10_000, probeTtlMs: 4000, storeTimeoutMs: 200, unavailableRetryMs: 5000 }, () => now);
    return { store, breaker, advance: (ms: number) => (now += ms), now: () => now };
  }

  it("starts closed and lets calls through", async () => {
    const { breaker } = setup();
    expect(await breaker.acquire()).toEqual({ allowed: true, probe: false });
  });

  it("opens after N failures in a row, then refuses calls until the wait is over", async () => {
    const { breaker, store, now } = setup();
    for (let i = 0; i < 2; i++) expect(await breaker.recordFailure(await breaker.acquire())).toBe("closed");
    expect(await breaker.recordFailure(await breaker.acquire())).toBe("open");

    const gate = await breaker.acquire();
    expect(gate).toEqual({ allowed: false, retryAt: new Date(now() + 10_000), state: "open" });
    expect((await store.get("fake-push")).state).toBe("open");
  });

  it("a success resets the failures-in-a-row count", async () => {
    const { breaker, store } = setup();
    await breaker.recordFailure(await breaker.acquire());
    await breaker.recordFailure(await breaker.acquire());
    await breaker.recordSuccess(await breaker.acquire());
    expect((await store.get("fake-push")).failures).toBe(0);
    expect(await breaker.recordFailure(await breaker.acquire())).toBe("closed");
  });

  it("after the wait it goes half-open and allows exactly ONE test call", async () => {
    const { breaker, store, advance } = setup();
    for (let i = 0; i < 3; i++) await breaker.recordFailure(await breaker.acquire());
    advance(10_001);

    const first = await breaker.acquire();
    const second = await breaker.acquire();
    expect(first).toEqual({ allowed: true, probe: true });
    expect(second).toMatchObject({ allowed: false, state: "half_open" });
    expect((await store.get("fake-push")).state).toBe("half_open");
  });

  it("test call works -> closed", async () => {
    const { breaker, store, advance } = setup();
    for (let i = 0; i < 3; i++) await breaker.recordFailure(await breaker.acquire());
    advance(10_001);
    expect(await breaker.recordSuccess(await breaker.acquire())).toBe("closed");
    expect(await store.get("fake-push")).toEqual({ state: "closed", failures: 0, openUntil: 0 });
    expect(await breaker.acquire()).toEqual({ allowed: true, probe: false });
  });

  it("test call fails -> open again for another full wait", async () => {
    const { breaker, advance, now } = setup();
    for (let i = 0; i < 3; i++) await breaker.recordFailure(await breaker.acquire());
    advance(10_001);
    expect(await breaker.recordFailure(await breaker.acquire())).toBe("open");
    expect(await breaker.acquire()).toEqual({ allowed: false, retryAt: new Date(now() + 10_000), state: "open" });
  });

  it("if the test caller dies, its slot frees itself after probeTtlMs", async () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) await breaker.recordFailure(await breaker.acquire());
    advance(10_001);
    await breaker.acquire(); // takes the probe slot, then "dies" (never records a result)
    advance(4001);
    expect(await breaker.acquire()).toEqual({ allowed: true, probe: true });
  });

  it("a late failure from a call allowed before the breaker opened does not extend the wait", async () => {
    const { breaker, store } = setup();
    const early = await breaker.acquire();
    for (let i = 0; i < 3; i++) await breaker.recordFailure(await breaker.acquire());
    const openUntil = (await store.get("fake-push")).openUntil;
    expect(await breaker.recordFailure(early)).toBe("open");
    expect((await store.get("fake-push")).openUntil).toBe(openUntil);
  });
});

describe("circuit breaker when Redis is down: fails CLOSED", () => {
  const options = { failureThreshold: 3, openMs: 10_000, probeTtlMs: 4000, storeTimeoutMs: 50, unavailableRetryMs: 5000 };
  const NOW = 2_000_000;

  // A store whose every call fails the way ioredis does with enableOfflineQueue: false.
  const brokenStore: BreakerStore = {
    get: async () => {
      throw new Error("Stream isn't writeable and enableOfflineQueue options is false");
    },
    set: async () => {
      throw new Error("down");
    },
    addFailure: async () => {
      throw new Error("down");
    },
    takeProbe: async () => {
      throw new Error("down");
    },
    releaseProbe: async () => {
      throw new Error("down");
    },
  };
  // A store that never answers (connected but stuck).
  const hangingStore: BreakerStore = {
    get: () => new Promise<never>(() => undefined),
    set: () => new Promise<never>(() => undefined),
    addFailure: () => new Promise<never>(() => undefined),
    takeProbe: () => new Promise<never>(() => undefined),
    releaseProbe: () => new Promise<never>(() => undefined),
  };

  it.each([
    ["throws", brokenStore],
    ["hangs past the timeout", hangingStore],
  ])("if the store %s: NOT allowed, try again after unavailableRetryMs", async (_label, store) => {
    const breaker = new CircuitBreaker("fake-push", store, options, () => NOW);
    expect(await breaker.acquire()).toEqual({ allowed: false, retryAt: new Date(NOW + 5000), state: "unavailable" });
  });

  it("recording a result never throws or hangs while the store is down", async () => {
    const breaker = new CircuitBreaker("fake-push", hangingStore, options, () => NOW);
    const gate = { allowed: true, probe: false } as const;
    await expect(breaker.recordSuccess(gate)).resolves.toBe("unavailable");
    await expect(new CircuitBreaker("fake-push", brokenStore, options, () => NOW).recordFailure(gate)).resolves.toBe("unavailable");
  });
});

describe("retry backoff edge cases (added in Phase 4)", () => {
  it("never waits less than the base delay for the first failure (0 or negative counts as 1)", () => {
    expect(retryDelayMs(0, POLICY, () => 0.5)).toBe(1000);
    expect(retryDelayMs(-3, POLICY, () => 0.5)).toBe(1000);
  });

  it("with maxAttempts = 1 the first failure is already final", () => {
    expect(isFinalAttempt(1, { ...POLICY, maxAttempts: 1 })).toBe(true);
  });

  it("every jittered wait stays inside +/-20% of its base and is never negative", () => {
    for (let failed = 1; failed <= 6; failed++) {
      const base = Math.min(1000 * 2 ** (failed - 1), POLICY.maxDelayMs);
      for (let i = 0; i <= 100; i++) {
        const delay = retryDelayMs(failed, POLICY, () => i / 100);
        expect(delay).toBeGreaterThanOrEqual(Math.round(base * 0.8));
        expect(delay).toBeLessThanOrEqual(Math.round(base * 1.2));
      }
    }
  });

  it("with no jitter configured, the wait is exact whatever the random value", () => {
    expect(retryDelayMs(3, { ...POLICY, jitterRatio: 0 }, () => 0.99)).toBe(4000);
  });
});

describe("circuit breaker edge cases (added in Phase 4)", () => {
  const options = { failureThreshold: 1, openMs: 10_000, probeTtlMs: 4000, storeTimeoutMs: 200, unavailableRetryMs: 5000 };

  it("a threshold of 1 opens on the very first failure, storing openUntil and resetting the count", async () => {
    const now = 5_000_000;
    const store = new MemoryBreakerStore(() => now);
    const breaker = new CircuitBreaker("fake-email", store, options, () => now);
    expect(await breaker.recordFailure(await breaker.acquire())).toBe("open");
    expect(await store.get("fake-email")).toEqual({ state: "open", failures: 0, openUntil: now + 10_000 });
  });

  it("a success while already healthy does not write to the shared store", async () => {
    const store = new MemoryBreakerStore(() => 0);
    let writes = 0;
    const set = store.set.bind(store);
    store.set = async (provider, state) => {
      writes += 1;
      await set(provider, state);
    };
    const breaker = new CircuitBreaker("fake-push", store, options, () => 0);
    await breaker.recordSuccess(await breaker.acquire());
    expect(writes).toBe(0);
  });

  it("breakers for different providers share one store but never affect each other", async () => {
    const store = new MemoryBreakerStore(() => 0);
    const push = new CircuitBreaker("fake-push", store, options, () => 0);
    const email = new CircuitBreaker("fake-email", store, options, () => 0);
    await push.recordFailure(await push.acquire());
    expect((await store.get("fake-push")).state).toBe("open");
    expect(await email.acquire()).toEqual({ allowed: true, probe: false });
  });
});
