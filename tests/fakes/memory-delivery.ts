// In-memory versions of the delivery store, provider call log, and breaker store,
// with the same rules as the real ones (one row per channel, one live claim, one
// success per key, only due rows claimable). Real Postgres/Redis behaviour is
// proven in docs/proofs/phase-3a-delivery.txt and docs/proofs/phase-3b-*.txt.
import type { ProviderCallOutcome } from "../../src/adapters/fake-provider.js";
import type { ProviderCallLog } from "../../src/adapters/fake-provider.js";
import type { Channel } from "../../src/domain/channel-strategy.js";
import { CLOSED, type BreakerState, type BreakerStore } from "../../src/domain/circuit-breaker.js";
import type { NotificationStatus } from "../../src/domain/notifications.js";
import type { ClaimResult, DeliveryContext, DeliveryRow, DeliveryStore } from "../../src/workers/delivery-processor.js";

export type Call = {
  deliveryId: string;
  provider: string;
  idempotencyKey: string;
  outcome: ProviderCallOutcome;
  providerMessageId: string | null;
};

export class MemoryCallLog implements ProviderCallLog {
  calls: Call[] = [];

  async findSuccess(provider: string, key: string) {
    return this.calls.find((c) => c.provider === provider && c.idempotencyKey === key && c.outcome === "success")?.providerMessageId ?? null;
  }

  async record(call: Call) {
    if (call.outcome === "success" && (await this.findSuccess(call.provider, call.idempotencyKey))) return false;
    this.calls.push(call);
    return true;
  }

  successes(key?: string) {
    return this.calls.filter((c) => c.outcome === "success" && (key === undefined || c.idempotencyKey === key)).length;
  }
}

type Delivery = {
  id: string;
  notificationId: string;
  channel: Channel;
  status: DeliveryRow["status"];
  claimedUntil: number | null;
  nextAttemptAt: number;
  attempts: number;
  breakerDeferrals: number;
  providerMessageId: string | null;
  lastError: string | null;
};

export class MemoryDeliveryStore implements DeliveryStore {
  contexts = new Map<string, DeliveryContext>();
  deliveries: Delivery[] = [];
  deadLetters: Array<{ deliveryId: string; reason: string }> = [];
  statuses = new Map<string, NotificationStatus>();
  /** Fake clock in ms. Tests move it forward. */
  clock: number;
  private nextId = 1;

  constructor(start: Date) {
    this.clock = start.getTime();
  }

  now = () => new Date(this.clock);

  async loadContext(id: string) {
    return this.contexts.get(id) ?? null;
  }

  async ensureDelivery(notificationId: string, channel: Channel): Promise<DeliveryRow> {
    let row = this.deliveries.find((d) => d.notificationId === notificationId && d.channel === channel);
    if (!row) {
      row = {
        id: `d${this.nextId++}`,
        notificationId,
        channel,
        status: "pending",
        claimedUntil: null,
        nextAttemptAt: this.clock,
        attempts: 0,
        breakerDeferrals: 0,
        providerMessageId: null,
        lastError: null,
      };
      this.deliveries.push(row);
    }
    return { id: row.id, status: row.status, attempts: row.attempts, breakerDeferrals: row.breakerDeferrals };
  }

  async claim(id: string, leaseMs: number): Promise<ClaimResult> {
    const row = this.row(id);
    if (row.status !== "pending" || (row.claimedUntil !== null && row.claimedUntil >= this.clock)) return "held";
    if (row.nextAttemptAt > this.clock) return "not_due";
    row.claimedUntil = this.clock + leaseMs;
    return "claimed";
  }

  async markSent(id: string, providerMessageId: string) {
    const row = this.row(id);
    if (row.status === "pending") Object.assign(row, { status: "sent", providerMessageId, claimedUntil: null, attempts: row.attempts + 1, breakerDeferrals: 0 });
  }

  async scheduleRetry(id: string, reason: string, delayMs: number) {
    const row = this.row(id);
    if (row.status === "pending") {
      Object.assign(row, { attempts: row.attempts + 1, lastError: reason, claimedUntil: null, nextAttemptAt: this.clock + delayMs, breakerDeferrals: 0 });
    }
  }

  async markDead(id: string, reason: string) {
    const row = this.row(id);
    if (row.status !== "pending") return;
    Object.assign(row, { status: "dead", attempts: row.attempts + 1, lastError: reason, claimedUntil: null, breakerDeferrals: 0 });
    this.deadLetters.push({ deliveryId: id, reason });
  }

  async deferForBreaker(id: string, retryAt: Date) {
    const row = this.row(id);
    if (row.status === "pending") Object.assign(row, { nextAttemptAt: retryAt.getTime(), claimedUntil: null, breakerDeferrals: row.breakerDeferrals + 1 });
  }

  async nextDueAt(notificationId: string) {
    const times = this.deliveries
      .filter((d) => d.notificationId === notificationId && d.status === "pending")
      .filter((d) => d.claimedUntil === null || d.claimedUntil < this.clock)
      .map((d) => d.nextAttemptAt);
    return times.length > 0 ? new Date(Math.min(...times)) : null;
  }

  async markNoChannels(notificationId: string) {
    this.statuses.set(notificationId, "no_channels");
  }

  async settle(notificationId: string) {
    const rows = this.deliveries.filter((d) => d.notificationId === notificationId);
    if (rows.length === 0 || rows.some((r) => r.status === "pending")) return null;
    const sent = rows.filter((r) => r.status === "sent").length;
    const status: NotificationStatus = sent === rows.length ? "delivered" : sent > 0 ? "partially_delivered" : "failed";
    this.statuses.set(notificationId, status);
    return status;
  }

  row(id: string) {
    const row = this.deliveries.find((d) => d.id === id);
    if (!row) throw new Error(`no delivery ${id}`);
    return row;
  }
}

export class MemoryBreakerStore implements BreakerStore {
  states = new Map<string, BreakerState>();
  probes = new Map<string, number>();

  constructor(private readonly clock: () => number) {}

  async get(provider: string) {
    return this.states.get(provider) ?? CLOSED;
  }

  async set(provider: string, state: BreakerState) {
    this.states.set(provider, state);
  }

  async addFailure(provider: string) {
    const current = await this.get(provider);
    const next = { ...current, failures: current.failures + 1 };
    this.states.set(provider, next);
    return next.failures;
  }

  async takeProbe(provider: string, ttlMs: number) {
    const heldUntil = this.probes.get(provider);
    if (heldUntil !== undefined && heldUntil > this.clock()) return false;
    this.probes.set(provider, this.clock() + ttlMs);
    return true;
  }

  async releaseProbe(provider: string) {
    this.probes.delete(provider);
  }
}
