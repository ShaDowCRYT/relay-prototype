import type { Redis } from "ioredis";

// An on/off switch for a fake provider, kept in Redis so a drill can take a provider
// "fully down" and bring it back without restarting any worker. Only the fake
// providers read it; a real provider would simply be down.
const key = (provider: string) => `relay:fake-provider:${provider}:down`;

/** Returns a check the fake provider calls before every send. If Redis cannot be read, the provider counts as up. */
export function downSwitch(redis: Redis, provider: string): () => Promise<boolean> {
  return async () => {
    try {
      return (await redis.exists(key(provider))) === 1;
    } catch {
      return false;
    }
  };
}

export async function setProviderDown(redis: Redis, provider: string, down: boolean): Promise<void> {
  if (down) await redis.set(key(provider), "1");
  else await redis.del(key(provider));
}
