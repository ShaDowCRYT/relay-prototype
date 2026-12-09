# 0005: Surviving a database outage

Status: accepted (Phase 5b)

## Problem
A check before drill (e) stopped Postgres for 15 seconds: the API process crashed ("terminating connection
due to administrator command" emitted as an unhandled "error" event on the pg pool). Requests also had no
connection timeout, database errors answered 500, and delivery jobs had BullMQ's default of one attempt, so
a short outage failed them for good.

## Decision
- Every pool gets an "error" listener (a dropped idle connection is logged, not fatal) and a 3-second
  connect timeout, so requests fail fast instead of hanging (`src/db/pool.ts`).
- Connection-type errors (network codes, SQLSTATE class 08, 57P01-57P03, 53300, and pg's code-less
  "Connection terminated" / connect-timeout messages; raw or in `error.cause`) answer
  **503 database_unavailable with Retry-After: 5**. Every other error stays 500 (`src/lib/db-errors.ts`).
  Clients retry with the same Idempotency-Key, which is safe.
- Delivery jobs retry in BullMQ when processing throws (database or Redis unreachable): 10 attempts,
  exponential backoff from 1 s, about 17 minutes in total (`JOB_RETRY`). Provider failures are still handled
  inside the job by the delivery retry policy, not by this.

## What we gave up
- An outage longer than about 17 minutes can still fail a job for good; a notification that had no delivery
  rows yet then stays "queued" (the recovery sweep only re-queues notifications that have delivery rows).
- During a database outage the circuit breakers can open although the providers are healthy (drill (e)),
  because the fake provider's call log write fails inside the send.
- No failover: one Postgres means the outage lasts as long as Postgres is down (clean 503s, not service).
