// PATTERN: Circuit breaker (one per provider).
// Like the fuse box in a house: after too many failures in a row, the breaker
// "opens" and we stop calling that provider for a while, instead of sending it
// thousands of calls it will only reject. After the wait it goes "half-open" and
// lets exactly ONE test call through:
//   test call works  -> "closed" again (normal service)
//   test call fails  -> "open" again for another wait
//
//   closed --N failures in a row--> open --wait--> half_open --success--> closed
//                                     ^                |
//                                     +----failure-----+
//
// The state lives in a shared store (Redis), so every worker obeys the same breaker
// and the API can show it in /health.

import { describeError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { withTimeout } from "../lib/timeout.js";

export type BreakerStateName = "closed" | "open" | "half_open";

export type BreakerState = {
  state: BreakerStateName;
  /** Failures in a row while closed. */
  failures: number;
  /** While open: when the wait ends (ms since epoch). */
  openUntil: number;
};

export const CLOSED: BreakerState = { state: "closed", failures: 0, openUntil: 0 };

export interface BreakerStore {
  get(provider: string): Promise<BreakerState>;
  set(provider: string, state: BreakerState): Promise<void>;
  /** Adds one to the failure count and returns the new count (atomic). */
  addFailure(provider: string): Promise<number>;
  /** Takes the single half-open test-call slot. True if we got it. It frees itself after ttlMs. */
  takeProbe(provider: string, ttlMs: number): Promise<boolean>;
  releaseProbe(provider: string): Promise<void>;
}

export type BreakerOptions = {
  /** Failures in a row that open the breaker. */
  failureThreshold: number;
  /** How long the breaker stays open before a test call is allowed. */
  openMs: number;
  /** How long the test-call slot is held if its caller dies. Longer than one send. */
  probeTtlMs: number;
  /** Longest wait for the shared store (Redis). Slower than this counts as unavailable. */
  storeTimeoutMs: number;
  /** While the store is unavailable, how long a delivery waits before asking again. */
  unavailableRetryMs: number;
  /**
   * Spreads out when refused callers come back: each retry time gets a random extra
   * wait of up to this fraction of the breaker wait (0.5 = up to 50%). Without it, every
   * job waiting on an open breaker wakes at the same moment, finds it still open and
   * sleeps again: drill (d) measured 165,689 such re-runs in a 5-minute outage.
   * Default 0 (exact times), which keeps tests simple.
   */
  waitJitterRatio?: number;
};

/** "unavailable": the breaker's state could not be read (Redis down), so we do not call. */
export type GateState = BreakerStateName | "unavailable";

export type Gate =
  | { allowed: true; probe: boolean }
  | { allowed: false; retryAt: Date; state: GateState };

export class CircuitBreaker {
  constructor(
    readonly provider: string,
    private readonly store: BreakerStore,
    private readonly options: BreakerOptions,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * Ask before every provider call. When not allowed, do NOT call; try again at retryAt.
   * Fails CLOSED: if the shared state cannot be read in time (Redis down), the answer is
   * "not allowed". We would rather delay a message than call a provider blind, since
   * every worker calling at once is exactly the flood the breaker exists to stop.
   */
  async acquire(): Promise<Gate> {
    try {
      return await withTimeout(this.decide(), this.options.storeTimeoutMs, "Circuit breaker store");
    } catch (error) {
      logger.warn("Circuit breaker state unavailable, not calling the provider", {
        provider: this.provider,
        ...describeError(error),
      });
      return { allowed: false, retryAt: this.later(this.now() + this.options.unavailableRetryMs, this.options.unavailableRetryMs), state: "unavailable" };
    }
  }

  /** Call after a successful send. Never throws: the send already happened. */
  async recordSuccess(gate: Gate): Promise<GateState> {
    return this.safely(async () => {
      const current = await this.store.get(this.provider);
      if (current.state !== "closed" || current.failures > 0) await this.store.set(this.provider, CLOSED);
      if (gate.allowed && gate.probe) await this.store.releaseProbe(this.provider);
      return "closed";
    });
  }

  /** Call after a failed send. Never throws: the retry decision must still be made. */
  async recordFailure(gate: Gate): Promise<GateState> {
    return this.safely(async () => {
      const current = await this.store.get(this.provider);
      // A failed test call (or any failure while half-open) re-opens straight away.
      if ((gate.allowed && gate.probe) || current.state === "half_open") {
        await this.open();
        return "open";
      }
      // A call allowed just before another worker opened the breaker: leave it open.
      if (current.state === "open") return "open";
      const failures = await this.store.addFailure(this.provider);
      if (failures >= this.options.failureThreshold) {
        await this.open();
        return "open";
      }
      return "closed";
    });
  }

  /** `base` plus a random extra wait of up to waitJitterRatio x `waitMs` (see BreakerOptions). */
  private later(base: number, waitMs: number): Date {
    const ratio = this.options.waitJitterRatio ?? 0;
    return new Date(base + Math.round(this.random() * ratio * waitMs));
  }

  private async decide(): Promise<Gate> {
    const current = await this.store.get(this.provider);
    const now = this.now();
    if (current.state === "closed") return { allowed: true, probe: false };
    if (current.state === "open" && now < current.openUntil) {
      return { allowed: false, retryAt: this.later(current.openUntil, this.options.openMs), state: "open" };
    }
    // The wait is over (or we are already half-open): only one caller gets the test call.
    if (await this.store.takeProbe(this.provider, this.options.probeTtlMs)) {
      if (current.state === "open") await this.store.set(this.provider, { ...current, state: "half_open" });
      return { allowed: true, probe: true };
    }
    // Someone else is making the test call. Check back after it should have finished.
    return { allowed: false, retryAt: this.later(now + this.options.probeTtlMs, this.options.probeTtlMs), state: "half_open" };
  }

  // Recording a result must never crash the worker or hang it while Redis is down.
  // If it cannot be recorded, the breaker simply misses one data point.
  private async safely(work: () => Promise<GateState>): Promise<GateState> {
    try {
      return await withTimeout(work(), this.options.storeTimeoutMs, "Circuit breaker store");
    } catch (error) {
      logger.warn("Circuit breaker result not recorded (store unavailable)", { provider: this.provider, ...describeError(error) });
      return "unavailable";
    }
  }

  private async open(): Promise<void> {
    await this.store.set(this.provider, { state: "open", failures: 0, openUntil: this.now() + this.options.openMs });
    await this.store.releaseProbe(this.provider);
  }
}

/**
 * Growing wait for a delivery the breaker refuses again and again.
 * `baseMs` is the breaker's own wait (already jittered); each earlier refusal in a row
 * doubles it, up to `maxMs`. Jitter alone spread the wake-ups out but did not cut how
 * many there were (drill (d) re-run: 176,477), because every waiting job still woke once
 * per breaker wait. Doubling makes a long outage cost a few wake-ups per job, not dozens.
 * Never shorter than the breaker's own wait, so it cannot call before the breaker allows.
 */
export function breakerDeferralMs(baseMs: number, previousDeferrals: number, maxMs: number): number {
  const base = Math.max(0, baseMs);
  // 2^20 is already far past any cap; stopping there keeps the number finite.
  const grown = base * 2 ** Math.min(Math.max(0, previousDeferrals), 20);
  return Math.max(base, Math.min(maxMs, grown));
}
