# 0001: Idempotent accept and at-least-once outbox relay

Status: accepted (Phase 2)

## Problem
A client may send the same notification twice (network retry), sometimes at the same moment.
Relay must save it once, and must never lose a saved notification on its way to the queue.

## Options considered
1. Check "does this key exist?" in code, then insert. Two racing requests can both pass the check.
2. `INSERT ... ON CONFLICT (client_id, idempotency_key) DO NOTHING` and let Postgres decide.
3. Publish to the queue inside the API request.
4. Save an outbox row in the same transaction and publish from a separate relay.

## Decision
- Option 2: the unique constraint decides. A racing duplicate waits for the first insert, then gets the original.
- Same key with a different body (user or payload) returns **422 idempotency_key_reused**, not the old result.
- A replay returns the same 202 body plus an `Idempotent-Replayed: true` header.
- Option 4: PATTERN: Outbox. The relay publishes first, then marks the row published, then commits.
  Job ID = notification ID, so BullMQ keeps one job per notification while that job exists.
- Publishing to Redis times out after 5 seconds, so a Redis outage leaves rows pending instead of hanging.
- Finished jobs are kept 1 day (completed) and 7 days (failed), at most 100k each. BullMQ's default keeps
  them forever. The jobId filter only works while the old job is still kept, so it is a short-term filter;
  **the real safety net against a second send is deliveries UNIQUE (notification_id, channel)**.
- Poison rows (migration 0008): a row that fails to publish is pushed back by `next_attempt_at`
  (1s, 2s, 4s ... up to 60s) so it never blocks the rows behind it, keeps its `last_error`, and after
  `OUTBOX_MAX_ATTEMPTS` (default 20, about 15 minutes of failures) becomes `failed`; its notification
  becomes `failed` too, visible through GET /v1/notifications/:id.

## What we gave up
- At-least-once, not exactly-once: a crash after publishing but before the commit publishes that row again.
  BullMQ's job ID and (in Phase 3) the deliveries unique constraint absorb the duplicate.
- A long Redis outage (over about 15 minutes) can mark rows `failed` even though nothing was wrong with
  them. They are kept, not lost, but a human has to re-queue them. Phase 5's 60-second Redis drill is well
  inside the limit.
- The relay holds row locks while it talks to Redis. Fine at this size; a larger system would claim rows,
  commit, then publish with a "claimed until" timestamp instead.
