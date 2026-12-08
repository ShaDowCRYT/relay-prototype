// Startup guard (AGENTS.md ports block).
// Other projects on this machine use the default Postgres and Redis ports.
// If Relay's settings point at one of those ports, Relay could read or wipe
// another project's data. So the app refuses to start instead.

/** Ports that belong to other projects. Relay must never connect to them. */
export const BLOCKED_PORTS: ReadonlySet<number> = new Set([5432, 5433, 6379]);

// A URL without an explicit port silently uses the protocol's default port,
// so "redis://localhost" really means port 6379. We must treat it that way.
const DEFAULT_PORTS: Readonly<Record<string, number>> = {
  "postgres:": 5432,
  "postgresql:": 5432,
  "redis:": 6379,
  "rediss:": 6379,
};

const RELAY_PORTS = { DATABASE_URL: 5441, REDIS_URL: 6391 } as const;

export type GuardedKey = keyof typeof RELAY_PORTS;

export class StartupGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupGuardError";
  }
}

/** Returns the port a connection URL will really use, or null if unknown. */
export function effectivePort(url: URL): number | null {
  if (url.port !== "") {
    return Number(url.port);
  }
  return DEFAULT_PORTS[url.protocol] ?? null;
}

// The error message names the setting and the port only. It never includes the
// URL itself, because the URL can contain a password.
function checkOne(key: GuardedKey, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new StartupGuardError(`${key} is not a valid URL. Relay will not start.`);
  }

  const port = effectivePort(parsed);
  if (port !== null && BLOCKED_PORTS.has(port)) {
    throw new StartupGuardError(
      `${key} points to port ${port}, which belongs to another project. ` +
        `Relay uses port ${RELAY_PORTS[key]}. Fix ${key} in your .env. Relay will not start.`,
    );
  }
}

/** Throws StartupGuardError if DATABASE_URL or REDIS_URL uses a blocked port. */
export function assertSafeConnectionUrls(
  env: Partial<Record<GuardedKey, string | undefined>>,
): void {
  for (const key of Object.keys(RELAY_PORTS) as GuardedKey[]) {
    const value = env[key];
    if (value !== undefined && value !== "") {
      checkOne(key, value);
    }
  }
}
