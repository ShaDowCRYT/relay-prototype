// PATTERN: Adapter (two fake providers behind the ChannelAdapter interface).
// Stand-ins for real push and email services, built to misbehave on purpose:
//   - fail randomly (failRate)
//   - sometimes hang far past the caller's timeout (timeoutRate)
//   - remember idempotency keys, like real providers (Stripe, SendGrid, FCM...) do
// Every call is written to provider_calls, so proofs can count REAL sends.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Channel } from "../domain/channel-strategy.js";
import { ProviderError, type ChannelAdapter, type ChannelMessage, type SendResult } from "./channel-adapter.js";

export type ProviderCallOutcome = "success" | "failure" | "timeout" | "duplicate";

/** The fake provider's own memory. Stored in Postgres so it survives a worker crash, like a real external service would. */
export interface ProviderCallLog {
  /** The message id of the earlier successful send for this key, if any. */
  findSuccess(provider: string, idempotencyKey: string): Promise<string | null>;
  /**
   * Records one call. For outcome "success", returns false (and records nothing) if
   * a success already exists for this key; the database allows only one.
   */
  record(call: {
    deliveryId: string;
    provider: string;
    idempotencyKey: string;
    outcome: ProviderCallOutcome;
    providerMessageId: string | null;
  }): Promise<boolean>;
}

export type FakeProviderOptions = {
  channel: Channel;
  provider: string;
  log: ProviderCallLog;
  /** Chance (0-1) the provider rejects a send. */
  failRate: number;
  /** Chance (0-1) the provider hangs instead of answering. */
  timeoutRate: number;
  /** Typical time for the answer to come back. Each call uses 50%-150% of this. */
  latencyMs: number;
  /** How long a "hang" lasts. Must be longer than the caller's timeout. */
  hangMs?: number;
  /** When this says true, the provider is fully down: every call fails. Used by drills. */
  isDown?: () => Promise<boolean>;
  /**
   * NEGATIVE CONTROL ONLY: behave like a provider with NO idempotency support. Every
   * call is treated as a brand-new message, even with a key it has seen before.
   */
  ignoreIdempotencyKey?: boolean;
  random?: () => number;
  wait?: (ms: number) => Promise<unknown>;
};

export class FakeProvider implements ChannelAdapter {
  readonly channel: Channel;
  readonly provider: string;
  private readonly options: Required<FakeProviderOptions>;

  constructor(options: FakeProviderOptions) {
    this.channel = options.channel;
    this.provider = options.provider;
    this.options = {
      hangMs: 10_000,
      random: Math.random,
      wait: sleep,
      isDown: async () => false,
      ignoreIdempotencyKey: false,
      ...options,
    };
  }

  async send(message: ChannelMessage, idempotencyKey: string): Promise<SendResult> {
    const { log, random, wait, failRate, timeoutRate, hangMs, isDown, ignoreIdempotencyKey } = this.options;
    if (ignoreIdempotencyKey) return this.sendWithoutMemory(message, idempotencyKey);
    // Relay always uses the delivery id as the idempotency key, so the call log can
    // link each call back to its delivery row.
    const call = { deliveryId: idempotencyKey, provider: this.provider, idempotencyKey };

    // A provider that is down answers nothing useful, not even "duplicate".
    if (await isDown()) {
      await log.record({ ...call, outcome: "failure", providerMessageId: null });
      await wait(this.latency());
      throw new ProviderError(this.provider, "service unavailable (provider is down)");
    }

    // Like a real provider: a key it has already sent for is answered with the
    // original message id, and nothing is sent again.
    const earlier = await log.findSuccess(this.provider, idempotencyKey);
    if (earlier) {
      await log.record({ ...call, outcome: "duplicate", providerMessageId: earlier });
      await wait(this.latency());
      return { providerMessageId: earlier, duplicate: true };
    }

    const roll = random();
    if (roll < timeoutRate) {
      await log.record({ ...call, outcome: "timeout", providerMessageId: null });
      await wait(hangMs);
      throw new ProviderError(this.provider, "no answer (hung)");
    }
    if (roll < timeoutRate + failRate) {
      await log.record({ ...call, outcome: "failure", providerMessageId: null });
      await wait(this.latency());
      throw new ProviderError(this.provider, `rejected the ${this.channel} message for ${message.userId}`);
    }

    // The provider sends the message and records it FIRST, then the answer travels
    // back to us (the wait). If our worker dies during that wait, the message WAS
    // sent but we never heard; that is exactly the real-world crash case.
    const providerMessageId = `${this.provider}-${randomUUID()}`;
    const recorded = await log.record({ ...call, outcome: "success", providerMessageId });
    if (!recorded) {
      // Another call with the same key won the race; answer like a duplicate.
      const original = await log.findSuccess(this.provider, idempotencyKey);
      await log.record({ ...call, outcome: "duplicate", providerMessageId: original });
      await wait(this.latency());
      return { providerMessageId: original ?? providerMessageId, duplicate: true };
    }
    await wait(this.latency());
    return { providerMessageId, duplicate: false };
  }

  // NEGATIVE CONTROL: no "have I sent this key before?" lookup, and each call is filed
  // under its own unique key. The fake's database rule (one success per provider + key)
  // therefore never sees two calls with the same key, exactly like a real provider that
  // keeps no idempotency memory. The delivery id is still recorded on every call, so
  // the proof can count real sends per delivery.
  private async sendWithoutMemory(message: ChannelMessage, deliveryId: string): Promise<SendResult> {
    const { log, random, wait, failRate, timeoutRate, hangMs } = this.options;
    const call = { deliveryId, provider: this.provider, idempotencyKey: `${deliveryId}#no-memory-${randomUUID()}` };
    const roll = random();
    if (roll < timeoutRate) {
      await log.record({ ...call, outcome: "timeout", providerMessageId: null });
      await wait(hangMs);
      throw new ProviderError(this.provider, "no answer (hung)");
    }
    if (roll < timeoutRate + failRate) {
      await log.record({ ...call, outcome: "failure", providerMessageId: null });
      await wait(this.latency());
      throw new ProviderError(this.provider, `rejected the ${this.channel} message for ${message.userId}`);
    }
    const providerMessageId = `${this.provider}-${randomUUID()}`;
    await log.record({ ...call, outcome: "success", providerMessageId });
    await wait(this.latency());
    return { providerMessageId, duplicate: false };
  }

  private latency(): number {
    return Math.round(this.options.latencyMs * (0.5 + this.options.random()));
  }
}

/** Every provider name Relay has. /health shows a circuit breaker for each. */
export const PROVIDERS = ["fake-push", "fake-email"] as const;

export function createFakePush(options: Omit<FakeProviderOptions, "channel" | "provider">): FakeProvider {
  return new FakeProvider({ ...options, channel: "push", provider: "fake-push" });
}

export function createFakeEmail(options: Omit<FakeProviderOptions, "channel" | "provider">): FakeProvider {
  return new FakeProvider({ ...options, channel: "email", provider: "fake-email" });
}
