import { createHash } from "node:crypto";

// API keys are long random strings, so one fast SHA-256 is enough. Slow hashes
// (like for passwords) exist to stop guessing short human passwords, which a
// 32+ character random key already prevents. Fast matters: every request hashes.
export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}
