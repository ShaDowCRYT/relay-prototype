import { describe, expect, it } from "vitest";
import type { ChannelAdapter, ChannelMessage, SendResult } from "../src/adapters/channel-adapter.js";
import { createFakeEmail, createFakePush } from "../src/adapters/fake-provider.js";
import { DEFAULT_PREFERENCES, type Channel, type UserPreferences } from "../src/domain/channel-strategy.js";
import { processNotification, type DeliveryDeps } from "../src/workers/delivery-processor.js";
import { MemoryCallLog, MemoryDeliveryStore } from "./fakes/memory-delivery.js";

const NOON_UTC = new Date("2026-12-08T12:00:00Z");
const noWait = async () => undefined;

function setup(options: { roll?: number; preferences?: UserPreferences | null } = {}) {
  const store = new MemoryDeliveryStore();
  const log = new MemoryCallLog();
  const fake = { log, failRate: 0.3, timeoutRate: 0.05, latencyMs: 0, random: () => options.roll ?? 0.9, wait: noWait };
  const adapters = new Map<Channel, ChannelAdapter>([
    ["push", createFakePush(fake)],
    ["email", createFakeEmail(fake)],
  ]);
  store.contexts.set("n1", {
    notificationId: "n1",
    userId: "user-0001",
    payload: { title: "Hi", body: "Hello" },
    preferences: options.preferences === undefined ? DEFAULT_PREFERENCES : options.preferences,
  });
  const deps: DeliveryDeps = { store, adapters, sendTimeoutMs: 50, leaseMs: 15_000, now: () => NOON_UTC };
  return { store, log, deps, adapters };
}

describe("processNotification", () => {
  it("delivers on every chosen channel and marks the notification delivered", async () => {
    const { store, log, deps } = setup();
    const result = await processNotification(deps, "n1");
    expect(result).toMatchObject({ kind: "processed", channels: { push: "sent", email: "sent" }, status: "delivered" });
    expect(store.deliveries.map((d) => [d.channel, d.status])).toEqual([["push", "sent"], ["email", "sent"]]);
    expect(log.successes()).toBe(2);
  });

  it("marks a delivery failed with the error when the provider rejects it (no retry in 3a)", async () => {
    const { store, deps } = setup({ roll: 0.2 });
    const result = await processNotification(deps, "n1");
    expect(result).toMatchObject({ channels: { push: "failed", email: "failed" }, status: "failed" });
    expect(store.deliveries[0]?.lastError).toContain("ProviderError");
  });

  it("marks a delivery failed when the provider hangs past the send timeout", async () => {
    const { store, deps, adapters } = setup();
    const hanging: ChannelAdapter = {
      channel: "push",
      provider: "hanging",
      send: () => new Promise<SendResult>(() => undefined),
    };
    adapters.set("push", hanging);
    await processNotification(deps, "n1");
    expect(store.deliveries.find((d) => d.channel === "push")).toMatchObject({ status: "failed" });
    expect(store.deliveries.find((d) => d.channel === "push")?.lastError).toContain("timed out");
  });

  it("running the same notification again creates no new rows and sends nothing new", async () => {
    const { store, log, deps } = setup();
    await processNotification(deps, "n1");
    const again = await processNotification(deps, "n1");
    expect(again).toMatchObject({ channels: { push: "already_done", email: "already_done" } });
    expect(store.deliveries).toHaveLength(2);
    expect(log.calls).toHaveLength(2);
  });

  it("two workers racing on the same notification: one sends, the other is refused by the claim", async () => {
    const { store, log, deps } = setup();
    const [a, b] = await Promise.all([processNotification(deps, "n1"), processNotification(deps, "n1")]);
    const outcomes = [a, b].flatMap((r) => (r.kind === "processed" ? Object.values(r.channels) : []));
    expect(outcomes.filter((o) => o === "sent")).toHaveLength(2); // one per channel
    expect(store.deliveries).toHaveLength(2);
    expect(log.successes()).toBe(2);
  });

  it("worker died after the provider sent (row still pending): the next run gets 'duplicate', not a second send", async () => {
    const { store, log, deps } = setup();
    // Simulate the crash: claim, provider sends, worker dies before markSent.
    const row = await store.ensureDelivery("n1", "push");
    await store.claim(row.id, deps.leaseMs);
    await deps.adapters.get("push")?.send({ userId: "user-0001", title: "Hi", body: "Hello" } as ChannelMessage, row.id);
    expect(store.row(row.id).status).toBe("pending");

    // While the dead worker's lease is live, nobody may take over.
    expect(await processNotification(deps, "n1")).toMatchObject({ channels: { push: "claimed_elsewhere" } });

    store.clock += deps.leaseMs + 1; // the lease runs out
    const result = await processNotification(deps, "n1");

    expect(result).toMatchObject({ channels: { push: "sent_duplicate" } });
    expect(store.row(row.id).status).toBe("sent");
    expect(log.successes(row.id)).toBe(1); // ONE real send
    expect(log.calls.filter((c) => c.idempotencyKey === row.id).map((c) => c.outcome)).toEqual(["success", "duplicate"]);
  });

  it("marks no_channels when the user turned everything off", async () => {
    const { store, deps } = setup({ preferences: { ...DEFAULT_PREFERENCES, push: false, email: false } });
    expect(await processNotification(deps, "n1")).toEqual({ kind: "no_channels" });
    expect(store.statuses.get("n1")).toBe("no_channels");
    expect(store.deliveries).toHaveLength(0);
  });

  it("uses default preferences (push + email) when the user has no preferences row", async () => {
    const { store, deps } = setup({ preferences: null });
    await processNotification(deps, "n1");
    expect(store.deliveries.map((d) => d.channel).sort()).toEqual(["email", "push"]);
  });

  it("during quiet hours: sends email now, asks to resume push later, and does not settle yet", async () => {
    const quiet = { ...DEFAULT_PREFERENCES, quietHoursStart: "11:00", quietHoursEnd: "13:00" };
    const { store, deps } = setup({ preferences: quiet });
    const result = await processNotification(deps, "n1");
    expect(result).toEqual({
      kind: "processed",
      channels: { email: "sent" },
      resumeAt: new Date("2026-12-08T13:00:00Z"),
      status: null,
    });
    expect(store.deliveries.map((d) => d.channel)).toEqual(["email"]);
  });

  it("returns missing for an unknown notification", async () => {
    const { deps } = setup();
    expect(await processNotification(deps, "nope")).toEqual({ kind: "missing" });
  });
});
