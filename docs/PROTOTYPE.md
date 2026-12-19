# Relay prototype

The critical path of Relay, a notification platform (graduation task Part 3, Option 1): accept a
notification, check the user's preferences, queue it, deliver it through two channels (fake push and
fake email providers that fail on purpose), retry, and prove that nothing is lost or sent twice.

Everything here was measured on one Windows laptop (Intel i7-6820HQ, 8 threads, 16 GB) with Postgres 17
and Redis 7 in Docker Desktop. Every number below comes from a saved proof file in `docs/proofs/`.

## 1. How to run it

Requirements: Node.js 24, Docker Desktop, and (for load tests) k6.

```bash
npm install
```

Copy `.env.example` to `.env` and fill in the empty values (the Postgres user, password and database name,
`DATABASE_URL` on `localhost:5441`, and a random `RELAY_DEV_API_KEY` of at least 32 characters).

```bash
docker compose up -d
```

```bash
npm run db:migrate
```

```bash
npm run db:seed
```

Then start the three services, each in its own terminal:

```bash
npm run dev
```

```bash
npm run worker:outbox
```

```bash
npm run worker:delivery
```

Send a notification (Git Bash; loads the key from `.env` without printing it):

```bash
set -a; . ./.env; set +a; curl -s -X POST localhost:3200/v1/notifications -H "content-type: application/json" -H "authorization: Bearer $RELAY_DEV_API_KEY" -H "idempotency-key: demo-1" -d '{"userId":"user-0001","title":"Hi","body":"Hello"}'
```

Ports are fixed: API 3200, Postgres 5441, Redis 6391. The app refuses to start if a URL points at another
project's port (5432, 5433, 6379), including a URL with no port.

Checks and proofs:

| Command | What it does |
|---|---|
| `node scripts/verify.mjs` | Build, typecheck, lint, all tests (also with no `.env`), secret scans |
| `npm run dev:reset` | LOCAL ONLY: empties notifications, outbox, deliveries, dead letters, provider calls, the queue, breakers and provider switches. Run it before every proof |
| `tsx --env-file=.env scripts/proof-no-duplicates.ts` | Phase 4: 2,000 + 500 repeats, kills the relay and a worker, checks the database |
| `tsx --env-file=.env scripts/proof-no-duplicates.ts --negative-control` | The same with duplicate protection turned off: must FAIL |
| `tsx --env-file=.env scripts/drills.ts <a\|b\|c\|d\|e>` | Phase 5b failure drills |
| `load-tests/README.md` | The k6 load test |

## 2. The design patterns, and where they live

| Pattern | What it does here | Code |
|---|---|---|
| **Outbox** | The notification and a "please deliver" event are saved in ONE transaction, so a crash can never leave a saved notification that nobody delivers. A relay moves pending events to the queue (`FOR UPDATE SKIP LOCKED`) and only then marks them published | `src/db/notifications-repository.ts`, `src/db/outbox-repository.ts`, `src/workers/outbox-relay.ts`, `src/workers/run-outbox-relay.ts` |
| **Strategy** | Chooses the channels for one user at one moment: preferences, quiet hours in the user's own time zone (push waits, email still goes) | `src/domain/channel-strategy.ts` |
| **Adapter** | One `send(message, idempotencyKey)` interface over every provider; FakePush and FakeEmail sit behind it and fail, hang, or go fully down on purpose | `src/adapters/channel-adapter.ts`, `src/adapters/fake-provider.ts` |
| **Retry with exponential backoff and jitter** | A failed send waits about 1 s, 2 s, 4 s, 8 s (±20%) and tries again; after 5 attempts it is dead and saved as a dead letter | `src/domain/retry-policy.ts`, `src/workers/delivery-processor.ts` |
| **Circuit breaker** | One per provider, shared through Redis: opens after 5 failures in a row, waits 10 s, allows one test call. While open (or while its state cannot be read), the provider is not called and no attempt is used up; refused callers come back after the wait plus a random extra of up to 50%, and a delivery refused again and again waits twice as long each time (capped at 60 s) | `src/domain/circuit-breaker.ts`, `src/lib/redis-breaker-store.ts`, `src/workers/delivery-processor.ts` |
| **Repository** | All SQL for one kind of data lives in one module | `src/db/*-repository.ts` |

How a second send is prevented (layers): the unique `(client_id, idempotency_key)` on notifications; job
id = notification id in BullMQ; unique `(notification_id, channel)` on deliveries; a short claim (lease)
on each delivery; and the delivery id passed to the provider as its idempotency key. Decision records:
`docs/decisions/0001` to `0006`.

## 3. Results of every proof and drill

| What was tested | Result | Proof file |
|---|---|---|
| Migrations, seed, unique rules and CHECK constraints | 10 migrations; duplicate key and duplicate delivery rejected with 23505; typos rejected | `phase-1-database.txt`, `phase-1-schema-check.txt` |
| Idempotent accept and outbox (Phase 2) | 20 racing requests with one key → 1 notification; relay force-killed at 625 of 3,000 published → after restart all 3,000 published, 0 pending, 3,000 jobs | `phase-2-accept-outbox.txt` |
| Poison outbox row | Pushed back with growing waits, gave up at its cap, rows behind it were not blocked | `phase-2-poison-retention-reset.txt` |
| Delivery worker killed mid-send (Phase 3a) | 16 deliveries caught after the provider sent but before saving; each answered "duplicate" on retry; one real send each | `phase-3a-delivery.txt` |
| Retry, dead letters, dead letter retry (Phase 3b) | 2,000 notifications at 30% failure: 3,502 sent, 20 dead (5 attempts each, each with a dead letter), 0 pending; 5 dead letters retried → sent once each; other client 404 | `phase-3b-retry-and-dead-letters.txt` |
| Both providers down 45 s (Phase 3b) | Breakers opened; ~1 call per provider every 10 s; all 528 deliveries sent after recovery, 0 dead | `phase-3b-breaker-provider-down.txt` |
| Quiet hours (real Redis) | Email at once; push held in a delayed job and sent 11 s after quiet hours ended | `phase-3b-quiet-hours.txt` |
| Redis down 44 s, switch gate | Fake-provider switch ignored outside development/test; breaker fails closed; 704 of 704 sent once after Redis returned | `phase-3b-redis-down-and-switch-gate.txt` |
| No duplicates under crashes (Phase 4) | 3 runs: 2,500 requests (500 repeats) → 2,000 notifications; relay and a worker force-killed; max 1 real send per delivery | `phase-4-no-duplicates.txt` |
| Negative control | Protection off → FAIL (6 deliveries sent twice); protection on → PASS | `phase-4-negative-control.txt` |
| k6 load test (Phase 5a) | ~150-200 requests/s within p95 < 200 ms on this laptop (design peak 5,800/s); queues first at the 10-connection API pool; root cause 2 commits per request flushed to disk | `phase-5a-load-test.txt`, `phase-5a/` |
| Drill (a) kill a worker mid-run | 6,000 of 6,000 accepted; 10,401 deliveries: 10,356 sent, 45 dead, 0 pending; 2 "duplicate" answers; 0 real double sends; done 61 s after the load | `phase-5b-failure-drills.txt` |
| Drill (b) 50% provider failures | 6,000 accepted; 9,874 sent, 527 dead (5.1%, matches 0.55⁵), 5,258 sent after retries, 22,099 provider calls; done 234 s after the load; 0 double sends | `phase-5b-failure-drills.txt` |
| Drill (c) Redis down 60 s | 11,999 of 11,999 accepted (202 throughout); outbox grew to 6,113; 0 provider calls while down (fail closed); caught up 221 s after Redis returned; 0 double sends | `phase-5b-failure-drills.txt` |
| Drill (d) providers down 5 minutes | Provider calls 1,718 → 1,785 in 5 minutes (one test call per provider every ~8 s); 0 died during the outage; 10,351 sent, 48 dead (all after recovery, from the normal 30% random failures); done 198 s after the providers came back; 0 double sends | `phase-5b-failure-drills.txt` |
| Drill (e) Postgres down 30 s | 3,200 clean 503s, `/health` 503, API never crashed; client retried all 3,200 with the same key → 202, 9,000 notifications for 9,000 keys; 6,090 job errors retried by BullMQ; 0 double sends | `phase-5b-failure-drills.txt` |
| Drill (d) re-run with breaker wait jitter | 176,477 "breaker open" re-runs (before: 165,689; not reduced); steadier queue; finished 101 s after recovery (before: 198 s); checks PASS, 0 double sends | `phase-5b-failure-drills.txt` |
| Drill (d) re-run with jitter + growing breaker wait | 75,124 "breaker open" re-runs (-55% vs 165,689); finished 193 s after recovery (slower than jitter alone, 101 s); 0 died during the outage; checks PASS, 0 double sends | `phase-5b-failure-drills.txt` |
| Before drill (e): Postgres stop on the old code | The API process crashed (unhandled pool "error" event). Fixed: pool error listener, 3 s connect timeout, 503 for connection errors, BullMQ job retries | `phase-5b-failure-drills.txt` |

## 4. Honest limits

- **Exactly-once delivery to an outside provider is impossible.** Relay gives at-least-once calls and
  at most one real send per delivery only because the provider honours idempotency keys. The negative
  control shows what happens without that: real double sends.
- **A timeout is ambiguous.** If a provider sends but answers too slowly on every attempt, Relay marks the
  delivery dead although it was delivered once (seen in `phase-3b-redis-down-and-switch-gate.txt`).
- **Throughput on this laptop is ~30x below the design peak.** Each accepted request needs 5 database
  round trips and 2 commits; delivery workers share the same database and slow accepting by ~70%; k6 and
  Docker Desktop share the same CPU. Fewer commits per request is the first optimisation.
- **One database, one Redis, one API.** No standby, no replicas, no load balancer: an API crash or a
  Postgres outage is a full outage for its duration (drill (e) shows clean 503s, not failover).
- **Waiting on an open breaker costs many short job re-runs.** Drill (b): 33,065; drill (d), 5 minutes:
  165,689. Jitter (`BREAKER_WAIT_JITTER_RATIO=0.5`) stopped jobs waking together but did not cut the count
  (176,477). A growing wait (each refusal in a row doubles that delivery's wait, up to
  `BREAKER_MAX_DEFERRAL_MS=60000`) cut it to 75,124, but the price is a slower recovery: jobs in the middle
  of a 60 s wait notice late, so the backlog cleared 193 s after the providers came back (jitter alone: 101 s).
  The cap trades re-runs against recovery time. Waking jobs only when the breaker closes would avoid both
  costs; not built.
- **A database outage can open the circuit breakers.** The fake provider writes its call log to the
  database, so a database error inside a send counts as a provider failure (drill (e)). Nothing is lost or
  doubled, but the breakers report a provider problem that is really a database problem.
- **A database outage longer than BullMQ's job retries (~17 minutes)** could leave a notification with no
  delivery rows stuck as "queued"; the recovery sweep only re-queues notifications that have delivery rows.
- **Redis state is shared, not transactional.** Two workers can race when opening a breaker; this changes
  when it opens by a call or two, never lets a send through twice.
- **Fake providers only.** No real push, email, SMS or WhatsApp; SMS and WhatsApp have no adapter.
- **Not built:** broadcasts and fan-out, rate limiting, templates, a preferences API, multi-region.
