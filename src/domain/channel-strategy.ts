// PATTERN: Strategy.
// Decides, for one user at one moment, which delivery channels to use now and which
// to hold back. The worker does not care HOW the choice is made: it asks for a plan
// and follows it. A different rule set (e.g. "email only for marketing") would be
// another function with the same shape, swapped in without touching the worker.

export const CHANNELS = ["push", "email", "sms", "whatsapp"] as const;
export type Channel = (typeof CHANNELS)[number];

// Channels that buzz or ring the user's phone. These wait during quiet hours.
// Email is silent, so it is still sent.
const INTERRUPTIVE: ReadonlySet<Channel> = new Set(["push", "sms", "whatsapp"]);

export type UserPreferences = {
  push: boolean;
  email: boolean;
  sms: boolean;
  whatsapp: boolean;
  /** "HH:MM" or "HH:MM:SS" (as Postgres returns a time), in the user's time zone. */
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  /** IANA time zone name, for example "Africa/Lagos". */
  timeZone: string;
};

/** Used when a user has no preferences row: the same defaults as the table. */
export const DEFAULT_PREFERENCES: UserPreferences = {
  push: true,
  email: true,
  sms: false,
  whatsapp: false,
  quietHoursStart: null,
  quietHoursEnd: null,
  timeZone: "UTC",
};

export type ChannelPlan = {
  /** Send these now. */
  sendNow: Channel[];
  /** Wanted, but held back by quiet hours. */
  deferred: Channel[];
  /** When quiet hours end (only set if something was deferred). */
  resumeAt: Date | null;
  /** Wanted, but Relay has no provider for them yet. */
  unsupported: Channel[];
};

const MINUTES_PER_DAY = 24 * 60;

function toMinutes(time: string): number {
  const [hours = "0", minutes = "0"] = time.split(":");
  return Number(hours) * 60 + Number(minutes);
}

/** The wall-clock minute of the day (0-1439) in `timeZone`. Falls back to UTC for an unknown zone. */
export function minuteOfDay(now: Date, timeZone: string): number {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/**
 * If `now` is inside quiet hours, returns how many minutes until they end; otherwise null.
 * Handles windows that cross midnight (22:00 to 06:00). Start == end means no quiet hours.
 */
export function minutesUntilQuietEnds(prefs: UserPreferences, now: Date): number | null {
  if (prefs.quietHoursStart === null || prefs.quietHoursEnd === null) return null;
  const start = toMinutes(prefs.quietHoursStart);
  const end = toMinutes(prefs.quietHoursEnd);
  if (start === end) return null;

  const current = minuteOfDay(now, prefs.timeZone);
  const inQuiet = start < end ? current >= start && current < end : current >= start || current < end;
  if (!inQuiet) return null;
  return (end - current + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

export function chooseChannels(
  prefs: UserPreferences,
  now: Date,
  supported: ReadonlySet<Channel>,
): ChannelPlan {
  const wanted = CHANNELS.filter((channel) => prefs[channel]);
  const unsupported = wanted.filter((channel) => !supported.has(channel));
  const usable = wanted.filter((channel) => supported.has(channel));

  const quietMinutesLeft = minutesUntilQuietEnds(prefs, now);
  if (quietMinutesLeft === null) {
    return { sendNow: usable, deferred: [], resumeAt: null, unsupported };
  }

  const deferred = usable.filter((channel) => INTERRUPTIVE.has(channel));
  return {
    sendNow: usable.filter((channel) => !INTERRUPTIVE.has(channel)),
    deferred,
    // Whole minutes are enough: "quiet until 06:00" means start at 06:00.
    resumeAt: deferred.length > 0 ? new Date(now.getTime() + quietMinutesLeft * 60_000) : null,
    unsupported,
  };
}
