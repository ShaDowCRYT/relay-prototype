// PATTERN: Adapter.
// Every delivery provider (push, email, later SMS/WhatsApp; fake or real) is wrapped
// behind this one interface. The delivery worker only ever calls send(); it never
// knows a provider's API, field names, or error format. Swapping FakePush for a real
// push service means writing one new class, with no change to the worker.

import type { Channel } from "../domain/channel-strategy.js";

/** What every channel needs to send, in Relay's own words (not any provider's). */
export type ChannelMessage = {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, string>;
};

export type SendResult = {
  providerMessageId: string;
  /** True when the provider recognised the idempotency key and did NOT send again. */
  duplicate: boolean;
};

export interface ChannelAdapter {
  readonly channel: Channel;
  readonly provider: string;
  /**
   * Sends one message. `idempotencyKey` must be the same on every retry of the same
   * delivery, so the provider can refuse to send twice. Throws ProviderError when the
   * provider refuses. May never return (a timeout); callers must wrap it in a timeout.
   */
  send(message: ChannelMessage, idempotencyKey: string): Promise<SendResult>;
}

export class ProviderError extends Error {
  constructor(provider: string, message: string) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
  }
}
