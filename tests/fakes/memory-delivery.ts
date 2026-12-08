// In-memory versions of the delivery store and provider call log, with the same
// rules as the Postgres ones (one row per channel, one live claim, one success per
// key). The real Postgres behaviour is proven in docs/proofs/phase-3a-delivery.txt.
import type { ProviderCallLog, ProviderCallOutcome } from "../../src/adapters/fake-provider.js";
import type { Channel } from "../../src/domain/channel-strategy.js";
import type { NotificationStatus } from "../../src/domain/notifications.js";
import type { DeliveryContext, DeliveryRow, DeliveryStore } from "../../src/workers/delivery-processor.js";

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
  attempts: number;
  providerMessageId: string | null;
  lastError: string | null;
};

export class MemoryDeliveryStore implements DeliveryStore {
  contexts = new Map<string, DeliveryContext>();
  deliveries: Delivery[] = [];
  statuses = new Map<string, NotificationStatus>();
  clock = 0;
  private nextId = 1;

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
        attempts: 0,
        providerMessageId: null,
        lastError: null,
      };
      this.deliveries.push(row);
    }
    return { id: row.id, status: row.status };
  }

  async claim(id: string, leaseMs: number) {
    const row = this.row(id);
    if (row.status !== "pending" || (row.claimedUntil !== null && row.claimedUntil >= this.clock)) return false;
    row.claimedUntil = this.clock + leaseMs;
    row.attempts += 1;
    return true;
  }

  async markSent(id: string, providerMessageId: string) {
    const row = this.row(id);
    if (row.status === "pending") Object.assign(row, { status: "sent", providerMessageId, claimedUntil: null });
  }

  async markFailed(id: string, reason: string) {
    const row = this.row(id);
    if (row.status === "pending") Object.assign(row, { status: "failed", lastError: reason, claimedUntil: null });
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
