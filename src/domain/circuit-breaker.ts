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
};

export type Gate =
  | { allowed: true; probe: boolean }
  | { allowed: false; retryAt: Date; state: BreakerStateName };

export class CircuitBreaker {
  constructor(
    readonly provider: string,
    private readonly store: BreakerStore,
    private readonly options: BreakerOptions,
    private readonly now: () => number = Date.now,
  ) {}

  /** Ask before every provider call. When not allowed, do NOT call; try again at retryAt. */
  async acquire(): Promise<Gate> {
    const current = await this.store.get(this.provider);
    const now = this.now();
    if (current.state === "closed") return { allowed: true, probe: false };
    if (current.state === "open" && now < current.openUntil) {
      return { allowed: false, retryAt: new Date(current.openUntil), state: "open" };
    }
    // The wait is over (or we are already half-open): only one caller gets the test call.
    if (await this.store.takeProbe(this.provider, this.options.probeTtlMs)) {
      if (current.state === "open") await this.store.set(this.provider, { ...current, state: "half_open" });
      return { allowed: true, probe: true };
    }
    // Someone else is making the test call. Check back after it should have finished.
    return { allowed: false, retryAt: new Date(now + this.options.probeTtlMs), state: "half_open" };
  }

  async recordSuccess(gate: Gate): Promise<BreakerStateName> {
    const current = await this.store.get(this.provider);
    if (current.state !== "closed" || current.failures > 0) await this.store.set(this.provider, CLOSED);
    if (gate.allowed && gate.probe) await this.store.releaseProbe(this.provider);
    return "closed";
  }

  async recordFailure(gate: Gate): Promise<BreakerStateName> {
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
  }

  private async open(): Promise<void> {
    await this.store.set(this.provider, { state: "open", failures: 0, openUntil: this.now() + this.options.openMs });
    await this.store.releaseProbe(this.provider);
  }
}
