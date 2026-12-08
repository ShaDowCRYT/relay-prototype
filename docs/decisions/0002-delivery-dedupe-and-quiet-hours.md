# 0002: How a delivery is never really sent twice, and quiet hours

Status: accepted (Phase 3a)

## Problem
A worker can die after the provider sent a message but before Relay saved "sent". The job is
then run again. Exactly-once delivery to an outside provider is impossible, so we need the
closest honest thing: never two real sends for one delivery.

## Decision
Three layers, from cheapest to strongest:
1. **One row per channel.** `INSERT ... ON CONFLICT (notification_id, channel) DO NOTHING`.
   Any number of jobs or workers end up with the same single delivery row.
2. **A claim (lease).** One atomic `UPDATE ... WHERE status = 'pending' AND claimed_until < now()`.
   Only one worker can hold a live claim. The lease (15 s) is longer than a send (2 s timeout) and
   shorter than BullMQ's job lock (30 s), so when a dead worker's job is re-run, its claim has expired.
3. **Provider idempotency key = delivery id.** The same key on every attempt. The provider refuses to
   send twice for a key and answers with the original message id. Our fake provider keeps that memory
   in `provider_calls`, with a partial unique index allowing one `success` per (provider, key).

Quiet hours (Strategy): during the user's quiet hours, in the user's own time zone, channels that
buzz the phone (push, SMS, WhatsApp) wait until quiet hours end; email still goes now. The same job is
moved to BullMQ's delayed set until then, and the already-sent channels are skipped on the re-run.
A user with no preferences row gets the table defaults (push + email, UTC, no quiet hours).

## What we gave up
- At-least-once **calls**: in the Phase 3a crash proof, 3,547 provider calls for 3,520 deliveries.
  Layer 3 depends on the provider honouring idempotency keys; a real provider without them could send twice.
- A timeout is treated as "not sent". A real provider might have sent anyway; the idempotency key covers
  that once retries exist (Phase 3b).
- A deferred channel has no delivery row until quiet hours end, so GET /v1/notifications/:id does not
  show it yet.
