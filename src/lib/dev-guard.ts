// Extra lock for destructive dev-only scripts (like dev:reset). The startup guard
// blocks other projects' ports; this goes further and allows ONLY Relay's own
// local services, so a reset can never wipe a shared or hosted database.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const REQUIRED = { DATABASE_URL: 5441, REDIS_URL: 6391 } as const;

export class DevGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevGuardError";
  }
}

/** Throws unless DATABASE_URL is localhost:5441 and REDIS_URL is localhost:6391. */
export function assertLocalDevTarget(env: { DATABASE_URL: string; REDIS_URL: string }): void {
  for (const key of Object.keys(REQUIRED) as Array<keyof typeof REQUIRED>) {
    let url: URL;
    try {
      url = new URL(env[key]);
    } catch {
      throw new DevGuardError(`${key} is not a valid URL. Refusing to run.`);
    }
    // Error messages name the setting, never the URL (it may contain a password).
    if (!LOCAL_HOSTS.has(url.hostname) || Number(url.port) !== REQUIRED[key]) {
      throw new DevGuardError(
        `${key} must point to localhost:${REQUIRED[key]} (Relay's local Docker). Refusing to run.`,
      );
    }
  }
}
