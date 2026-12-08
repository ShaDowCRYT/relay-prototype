# 0003: Retry, circuit breaker, dead letters, recovery

Status: accepted (Phase 3b)

## Problem
Providers fail at random and sometimes go fully down. A failed send must be retried without
hammering the provider, without ever sending twice, and without being lost.

## Decision
- **Retry per delivery, not per job.** A failed send keeps the delivery `pending`, counts the attempt,
  and sets `next_attempt_at` (PATTERN: Retry, ~1s, 2s, 4s, 8s with +/-20% jitter, 5 attempts, all from
  env). The same BullMQ job is moved to the delayed set until the earliest due delivery, so push and
  email retry independently and a channel already sent is never touched again.
- **"duplicate" is success.** The provider already sent it; the delivery is marked sent.
- **A timeout is retried with the same idempotency key** (the delivery id), so if the provider did send
  before hanging, the retry is answered "duplicate".
- **Circuit breaker per provider, shared in Redis** (PATTERN: Circuit breaker). Closed -> open after 5
  failures in a row -> half-open after 10 s with ONE test call (a Redis `SET NX` slot) -> closed or open
  again. Shared so every worker obeys the same breaker and the API can show it in `/health`.
  While open, the provider is not called: the delivery stays pending with `next_attempt_at` = end of the
  wait, and **no attempt is used up** (a breaker wait is not the message's fault).
- **Dead after the last attempt:** status `dead` and a `dead_letters` row, in one transaction. From 3b a
  delivery ends `sent` or `dead`.
- **Dead letter retry** (own client only; another client's id is 404, a second retry 409) resets the
  delivery to pending with fresh attempts, then queues a job with a NEW job id (the original id may still
  be kept by BullMQ and would be ignored).
- **Recovery** at worker startup and every 60 s: drain pending outbox rows, and re-queue deliveries that
  are pending and overdue by more than 60 s with no live claim.

## Added after Phase 3b review
- **The breaker fails CLOSED when Redis is down.** It reads its state over its own fast-fail Redis connection
  with a 500 ms timeout (`BREAKER_REDIS_TIMEOUT_MS`). If the state cannot be read: no provider call, the
  delivery stays pending and asks again after 5 s (`BREAKER_UNAVAILABLE_RETRY_MS`), no attempt used.
  Recording a result never throws or hangs. We would rather delay a message than call a provider blind.
  Note: in a full Redis outage workers cannot fetch jobs anyway; the rule protects jobs in hand and the
  reconnect window (proof: 12 refusals right after Redis came back).
- **The fake providers' Redis on/off switch only works with `NODE_ENV=development` or `test`.** A missing
  `NODE_ENV` counts as production, so the drill tool is off unless deliberately turned on. The drill script
  refuses to run otherwise too.
- **"Due" is decided by Postgres's clock** (inside the claim), never by comparing a database time with the
  worker's clock. The old comparison made new rows look "not due" and doubled job runs.

## What we gave up
- Breaker state can race between workers (two may open it at once, or a failure may be counted just after
  it opened). That changes WHEN it opens by a call or two; it never lets a send through twice.
- A failed half-open test call uses one of that delivery's attempts. In the 45 s outage proof no delivery
  went dead, but a very long outage could push a few deliveries to dead; they are kept as dead letters.
- If the dead letter retry endpoint's job publish fails, the delivery waits for the next recovery run
  (up to about 2 minutes) instead of starting at once, and the caller gets a 500 although the retry was saved.
- **A timeout is ambiguous.** If the provider sent but answered too slowly on every attempt, Relay marks the
  delivery dead although it was delivered once (seen in a proof run with answers close to the 2 s timeout).
  It is never sent twice; a dead letter retry gets "duplicate" and corrects it to sent. A real provider's
  "status by idempotency key" lookup would fix this; out of scope for the prototype.
