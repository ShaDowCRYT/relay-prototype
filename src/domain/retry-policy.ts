// PATTERN: Retry (with exponential backoff and jitter).
// A failed send is tried again after a growing wait: about 1s, 2s, 4s, 8s ...
// Growing waits stop us hammering a provider that is already struggling.
// Jitter (a small random change to each wait) stops thousands of deliveries that
// failed at the same moment from all retrying at the same moment again.

export type RetryPolicy = {
  /** Total attempts, including the first. After the last one fails, the delivery is dead. */
  maxAttempts: number;
  /** Wait after the first failure. Doubles after each further failure. */
  baseDelayMs: number;
  /** No wait is ever longer than this. */
  maxDelayMs: number;
  /** 0.2 means each wait is moved randomly by up to 20% either way. */
  jitterRatio: number;
};

/**
 * Wait before the next attempt, after `failedAttempts` failures (1 = the first try failed).
 * `random` returns 0..1; tests pass a fixed value.
 */
export function retryDelayMs(failedAttempts: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exponential = policy.baseDelayMs * 2 ** Math.max(0, failedAttempts - 1);
  const capped = Math.min(exponential, policy.maxDelayMs);
  const jitter = 1 + policy.jitterRatio * (2 * random() - 1);
  return Math.max(0, Math.round(capped * jitter));
}

/** True when this failure used up the last allowed attempt. */
export function isFinalAttempt(failedAttempts: number, policy: RetryPolicy): boolean {
  return failedAttempts >= policy.maxAttempts;
}
