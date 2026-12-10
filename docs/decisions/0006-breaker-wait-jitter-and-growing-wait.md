# 0006: Breaker wait jitter and a growing wait for repeated refusals

Status: accepted (Phase 5b, after drill (d))

## Problem
Drill (d) (both providers down for 5 minutes) caused 165,689 short "breaker open" job re-runs. Every
waiting job came back after exactly the breaker's 10-second wait, found it still open, and slept again.
The jobs also woke together (a stampede), so the queue swung between 47 and 5,213 waiting jobs.

## Decision
- **Jitter** (`BREAKER_WAIT_JITTER_RATIO`, default 0.5): a refused caller comes back after the breaker's
  wait plus a random extra of up to 50% of it (`src/domain/circuit-breaker.ts`). Re-run: steadier queue,
  backlog cleared 101 s after recovery instead of 198 s, but 176,477 re-runs (not fewer).
- **Growing wait** (`BREAKER_MAX_DEFERRAL_MS`, default 60000): `deliveries.breaker_deferrals` (migration
  0011) counts refusals in a row; each one doubles that delivery's next wait, up to the cap
  (`breakerDeferralMs`). The counter goes back to 0 whenever the provider is really called (sent, retry
  scheduled, or dead). Re-run: 75,124 re-runs (-55%).
- The counter lives in Postgres, next to `next_attempt_at`, so it survives a worker crash and every worker
  sees the same value.

## What we gave up
- Slower recovery: when the provider comes back, a delivery may be in the middle of a 60 s wait. Drill (d)
  finished 193 s after recovery with the growing wait, against 101 s with jitter alone. The cap trades
  re-runs against recovery time.
- One more database column and write per refusal (the refusal already wrote `next_attempt_at`, so it is the
  same UPDATE).
- Not built: waking waiting jobs only when the breaker closes (no wasted re-runs and fast recovery), because
  it needs a "breaker closed" event and a way to find the jobs waiting on that provider.
