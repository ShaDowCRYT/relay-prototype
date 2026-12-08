import { z } from "zod";
import { assertSafeConnectionUrls } from "./startup-guard.js";

// All settings are read and validated here, once, at startup.
// Nothing else in the app reads process.env directly.
const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3200),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
});

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Validates settings, then runs the startup guard.
 * Error messages list setting names only, never their values (values can hold secrets).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid settings. ${problems}`);
  }

  assertSafeConnectionUrls(result.data);
  return result.data;
}
