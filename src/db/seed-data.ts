// Builds the test users' preferences. Pure (no database) so it can be unit tested.
// The mix is deterministic, so every seed run creates the same data.

/** Fixed ID so re-running the seed updates the same client instead of adding another. */
export const SEED_CLIENT_ID = "00000000-0000-4000-8000-000000000001";
export const SEED_CLIENT_NAME = "Demo Client";
export const SEED_USER_COUNT = 1000;

export type SeedPreference = {
  userId: string;
  push: boolean;
  email: boolean;
  sms: boolean;
  whatsapp: boolean;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  timeZone: string;
};

/** "user-0001", "user-0002", ... */
export function seedUserId(index: number): string {
  return `user-${String(index).padStart(4, "0")}`;
}

// Mix (by user number n):
//   every 50th (n % 50 === 0) -> all channels off   (tests "no channels")
//   n % 10 === 1              -> push only
//   n % 10 === 2              -> email only
//   n % 10 === 3              -> push + email with quiet hours 22:00-06:00 Lagos time
//   everyone else             -> push + email
// SMS and WhatsApp stay off: the prototype only has fake push and email providers.
export function buildSeedPreference(n: number): SeedPreference {
  const base: SeedPreference = {
    userId: seedUserId(n),
    push: true,
    email: true,
    sms: false,
    whatsapp: false,
    quietHoursStart: null,
    quietHoursEnd: null,
    timeZone: "UTC",
  };

  if (n % 50 === 0) return { ...base, push: false, email: false };
  if (n % 10 === 1) return { ...base, email: false };
  if (n % 10 === 2) return { ...base, push: false };
  if (n % 10 === 3) {
    return { ...base, quietHoursStart: "22:00", quietHoursEnd: "06:00", timeZone: "Africa/Lagos" };
  }
  return base;
}

export function buildSeedPreferences(count = SEED_USER_COUNT): SeedPreference[] {
  return Array.from({ length: count }, (_, i) => buildSeedPreference(i + 1));
}
