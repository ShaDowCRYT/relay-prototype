import type { Redis } from "ioredis";
import { CLOSED, type BreakerState, type BreakerStateName, type BreakerStore } from "../domain/circuit-breaker.js";

const key = (provider: string) => `relay:breaker:${provider}`;
const probeKey = (provider: string) => `relay:breaker:${provider}:probe`;
const STATES: ReadonlySet<string> = new Set<BreakerStateName>(["closed", "open", "half_open"]);

// Circuit breaker state shared by every worker (and read by the API's /health).
// Each operation is one Redis command, so it is atomic on its own. Two workers can
// still race between a get and a set (e.g. both open the breaker); that only
// changes WHEN it opens, never lets a send through twice, so it is acceptable here.
export class RedisBreakerStore implements BreakerStore {
  constructor(private readonly redis: Redis) {}

  async get(provider: string): Promise<BreakerState> {
    const raw = await this.redis.hgetall(key(provider));
    const state = raw.state ?? "";
    if (!STATES.has(state)) return CLOSED;
    return {
      state: state as BreakerStateName,
      failures: Number(raw.failures ?? 0),
      openUntil: Number(raw.openUntil ?? 0),
    };
  }

  async set(provider: string, value: BreakerState): Promise<void> {
    await this.redis.hset(key(provider), {
      state: value.state,
      failures: String(value.failures),
      openUntil: String(value.openUntil),
    });
  }

  async addFailure(provider: string): Promise<number> {
    return this.redis.hincrby(key(provider), "failures", 1);
  }

  async takeProbe(provider: string, ttlMs: number): Promise<boolean> {
    // SET ... NX: only succeeds if nobody holds the slot. PX: frees itself if its holder dies.
    return (await this.redis.set(probeKey(provider), "1", "PX", ttlMs, "NX")) === "OK";
  }

  async releaseProbe(provider: string): Promise<void> {
    await this.redis.del(probeKey(provider));
  }
}
