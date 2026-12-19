# Relay

Relay is a notification platform. Many client apps send it notifications, and Relay delivers them by push,
email, SMS or WhatsApp while respecting each user's preferences and quiet hours. It retries failed
deliveries and keeps a dead-letter list of the ones that never got through.

Its three promises:

1. **Never lose a notification.** Once Relay answers `202`, the notification is saved and will be delivered or
   recorded as dead.
2. **Never send the same one twice.** A repeated request or a retry after a crash never produces a second real send.
3. **Survive failures.** A crashed worker, a provider outage, or Redis or Postgres going down delays messages
   but does not lose or duplicate them.

## Status

This is a **prototype of the critical path** (graduation task Part 3, Option 1): accept a notification, check
preferences, queue it, deliver it, retry, and prove there are no duplicates.

- Two channels are built, **push and email**, and both use **fake providers** that fail, hang or go fully
  down on purpose. There are no real providers.
- **SMS and WhatsApp are not built** (no adapter).

## Architecture

The API checks the request and saves the notification **and** an outbox event in **one Postgres transaction**,
then answers `202`. The outbox relay moves pending events onto a BullMQ queue in Redis. Delivery workers
take jobs, choose channels from the user's preferences, claim each delivery row, ask the provider's circuit
breaker, and call the provider through an adapter. A failed send is retried with backoff; after the last
attempt it becomes a dead letter. The full design is in [DESIGN.md](DESIGN.md).

```mermaid
flowchart LR
  C[Client app] -->|POST /v1/notifications + Idempotency-Key| A[API :3200]
  A -->|one transaction: notification + outbox row| P[(PostgreSQL :5441)]
  R[Outbox relay] -->|reads pending outbox rows| P
  R -->|publishes job| Q[(Redis :6391, BullMQ queue)]
  Q --> W[Delivery workers]
  W -->|claims deliveries, saves results| P
  W --> AD[Adapters]
  AD --> FP[FakePush]
  AD --> FE[FakeEmail]
```

## Quick start (Windows PowerShell)

You need **Node.js 24** and **Docker Desktop** (plus [k6](https://k6.io) only for the load test).

The ports are fixed: Compose project `relay`, **Postgres 5441**, **Redis 6391**, **API 3200**. The app refuses
to start if a URL points at 5432, 5433 or 6379, including a URL with no port.

```powershell
Copy-Item .env.example .env
```

Open `.env` and fill in the empty values: `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `DATABASE_URL`
(on `localhost:5441`, built from those three values), and a random `RELAY_DEV_API_KEY` of at least 32 characters.
`.env.example` shows how to make one. Never commit `.env`.

```powershell
docker compose up -d
```

```powershell
npm install
```

```powershell
npm run db:migrate
```

```powershell
npm run db:seed
```

`db:seed` creates a demo client and 1,000 users, and it is safe to run again. Then start each service in its own terminal:

```powershell
npm run dev
```

```powershell
npm run worker:outbox
```

```powershell
npm run worker:delivery
```

**Send a notification.** This reads the key from `.env` without printing it:

```powershell
$key = (Select-String -Path .env -Pattern '^RELAY_DEV_API_KEY=(.+)$').Matches[0].Groups[1].Value
$headers = @{ Authorization = "Bearer $key"; "Idempotency-Key" = "demo-1" }
$body = '{"userId":"user-0001","title":"Hi","body":"Hello"}'
$r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri http://localhost:3200/v1/notifications -Headers $headers -ContentType "application/json" -Body $body
$r.StatusCode; $r.Content
```

The answer is `202` with `{"id":"…","status":"accepted","createdAt":"…"}`.

**Send the same request again** with the same `Idempotency-Key`:

```powershell
$r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri http://localhost:3200/v1/notifications -Headers $headers -ContentType "application/json" -Body $body
$r.StatusCode; $r.Headers["Idempotent-Replayed"]; $r.Content
```

You get `202` again with the **same id** and the header `Idempotent-Replayed: true`. No second notification is
created. The same key with a different body returns `422`.

Other endpoints: `GET /v1/notifications/:id`, `GET /v1/dead-letters`, `POST /v1/dead-letters/:id/retry`,
`GET /health` (shows breaker state) and `GET /health/pool`.

## Tests, verify, proofs and drills

| Command | What it does |
|---|---|
| `npm test` | All Vitest tests. They need no `.env` and no running database |
| `npm run typecheck` / `npm run lint` / `npm run build` | TypeScript check, ESLint, and build |
| `node scripts/verify.mjs` | Build, typecheck, lint, tests (also with no `.env`), and secret scans |
| `npm run dev:reset` | LOCAL ONLY: empties notifications, outbox, deliveries, dead letters, provider calls, the queue and breakers, but keeps the seed. Run it before every proof |
| `npx tsx --env-file=.env scripts/proof-no-duplicates.ts` | 2,000 notifications + 500 repeats; force-kills the relay and a worker, then checks the database |
| `npx tsx --env-file=.env scripts/proof-no-duplicates.ts --negative-control` | The same run with duplicate protection off: it **must** FAIL |
| `npx tsx --env-file=.env scripts/drills.ts <a\|b\|c\|d\|e>` | Failure drills: (a) kill a worker, (b) 50% provider failures, (c) Redis down 60 s, (d) providers down 5 min, (e) Postgres down 30 s |
| `npx tsx --env-file=.env scripts/proof-poison-row.ts` | Proves that a poison outbox row gets growing waits and never blocks the rows behind it |
| `npx tsx --env-file=.env scripts/proof-delivery.ts provider <fake-push\|fake-email\|all> <down\|up>` | Switches a fake provider fully off or on (only with `NODE_ENV=development` or `test`) |
| `load-tests/README.md` | How to run the k6 load test (`load-tests/accept-peak.js`) |

Run the proof and drill scripts after `npm run dev:reset`, with no API or workers running: they start
everything themselves. Add `--append` to save the output into `docs/proofs/`.

## Design patterns

| Pattern | File | What it does |
|---|---|---|
| Outbox | `src/db/notifications-repository.ts`, `src/workers/outbox-relay.ts` | Saves the notification and its "please deliver" event in one transaction, so a crash can never leave a saved notification that nobody delivers |
| Strategy | `src/domain/channel-strategy.ts` | Chooses the channels for one user at one moment: preferences, plus quiet hours in the user's time zone (push waits, email still goes) |
| Adapter | `src/adapters/channel-adapter.ts`, `src/adapters/fake-provider.ts` | One `send(message, idempotencyKey)` interface over every provider; only this folder knows a provider's shape |
| Retry with backoff | `src/domain/retry-policy.ts`, `src/workers/delivery-processor.ts` | Waits about 1 s, 2 s, 4 s, 8 s (±20%) between attempts; after 5 attempts the delivery is dead and saved as a dead letter |
| Circuit breaker | `src/domain/circuit-breaker.ts`, `src/lib/redis-breaker-store.ts` | One per provider, shared through Redis: opens after 5 failures, waits 10 s, allows one test call. Fails closed if Redis cannot be read |

Each pattern is named in a `PATTERN:` comment in the code. Decision records are in [docs/decisions/](docs/decisions/).

## Results

All numbers come from the proof files, measured on one Windows laptop (i7-6820HQ, 8 threads, 16 GB).

| What was tested | Headline | Proof |
|---|---|---|
| Idempotent accept and outbox crash | 20 racing requests with one key → 1 notification; relay force-killed at 625 of 3,000 published → after restart all 3,000 published, 0 pending | [phase-2-accept-outbox.txt](docs/proofs/phase-2-accept-outbox.txt) |
| Delivery worker killed mid-send | 16 deliveries caught after the provider sent but before saving; each answered "duplicate" on retry; one real send each | [phase-3a-delivery.txt](docs/proofs/phase-3a-delivery.txt) |
| No duplicates under crashes | 3 runs: 2,500 requests (500 repeats) → 2,000 notifications; max 1 real send per delivery. Negative control: FAIL (6 deliveries sent twice) | [phase-4-no-duplicates.txt](docs/proofs/phase-4-no-duplicates.txt), [phase-4-negative-control.txt](docs/proofs/phase-4-negative-control.txt) |
| k6 load test | About 150–200 requests/s within p95 < 200 ms (design peak 5,800/s) | [phase-5a-load-test.txt](docs/proofs/phase-5a-load-test.txt) |
| Failure drills (a)–(e) | All 5 PASS, 0 double sends. Example: Redis down 60 s → 11,999 of 11,999 accepted, 0 provider calls while down; Postgres down 30 s → clean 503s, API never crashed | [phase-5b-failure-drills.txt](docs/proofs/phase-5b-failure-drills.txt) |

## Honest limits

From [docs/PROTOTYPE.md](docs/PROTOTYPE.md):

- **Exactly-once delivery to an outside provider is impossible.** Relay gives at-least-once calls, and at most one
  real send per delivery only because the provider honours idempotency keys.
- **Throughput on this laptop is ~30x below the design peak.** About 150–200 accepted requests per second versus
  5,800/s. Each request needs 5 database round trips and 2 commits.
- **Fake providers only.** There is no real push, email, SMS or WhatsApp, and SMS and WhatsApp have no adapter.
- **One database, one Redis, one API.** There is no standby or failover, so a Postgres outage is a full outage
  (clean 503s).
- **Waiting on an open breaker costs many short job re-runs** (the breaker stampede). In drill (d), 5 minutes
  of outage caused 165,689 re-runs. Jitter plus a growing wait cut that to 75,124, but recovery got slower
  (193 s instead of 101 s).
- **A timeout is ambiguous.** A provider that sends but answers too slowly every time ends up marked dead,
  although it delivered once.

## Repo layout

```
relay/
  src/
    api/          Express app and routes
    domain/       business rules: channel strategy, retry policy, circuit breaker
    adapters/     provider interface and the fake providers
    workers/      outbox relay, delivery worker, recovery
    db/           pool, SQL migrations, repositories (the only place SQL runs)
    lib/          config, startup guard, logger, helpers
  tests/          Vitest tests
  scripts/        verify.mjs, proofs, drills
  load-tests/     k6 script and how to run it
  docs/           PROTOTYPE.md, WORKFLOW.md, decisions/, proofs/
```

## Links

- [DESIGN.md](DESIGN.md): the full design
- [docs/PROTOTYPE.md](docs/PROTOTYPE.md): how to run it, every result, honest limits
- [docs/decisions/](docs/decisions/): decision records
- [docs/proofs/](docs/proofs/): raw proof and drill output
