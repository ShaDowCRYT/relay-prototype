# AGENTS.md: Relay

This file tells you HOW to behave while building Relay. Every rule here is an order.

## 1. Purpose

Relay is a notification platform (Part 3, Option 1 of the graduation task). Many client apps send notifications through Relay. It delivers push, email, SMS, and WhatsApp, respects user preferences, retries failed deliveries, and never sends the same notification twice.

- You build ONLY the prototype of the critical path: accept a notification request, check preferences, queue it, deliver through at least two channels (sandbox or fake providers that randomly fail), retry, and prove no duplicates are sent. Plus: at least 3 design patterns in real code with comments naming them, a k6 load test, and a failure drill.
- The developer writes `DESIGN.md`, `LEARNING-LOG.md`, the diagrams, and the videos. Never write or edit those. You may write `docs/PROTOTYPE.md` and proof files.
- The developer is a beginner. Explain in simple English. Explain any new term in one line.

**Current phase: Phase 5b (failure drills and docs/PROTOTYPE.md). Phases 0-5a are done. The prototype is complete.**

## 2. Ports and names (hard rule)

Use ONLY Docker Compose project name "relay", Postgres on host port 5441, Redis on host port 6391, API on port 3200. Never use 5432, 5433, 5440, 5442, 6379, 6390, 3000, 3001, 3100, 3300, or 8081.

- In `docker-compose.yml`: "name: relay" at the top; map Postgres "5441:5432" and Redis "6391:6379"; named volumes `relay_pgdata` and `relay_redisdata`; no fixed `container_name` values.
- In `.env.example` and code: `REDIS_URL=redis://localhost:6391`, `DATABASE_URL` (local) on localhost:5441, `PORT=3200`.
- Startup guard: if `REDIS_URL` or `DATABASE_URL` points to port 6379, 5432, or 5433, the app stops with a clear error, so it can never connect to another project by mistake. A URL with no port counts as its default port (5432 or 6379) and is blocked too. Code: `src/lib/startup-guard.ts`. Never remove or weaken it.

## 3. Stack (locked)

Never change, swap, or add to these without asking first.

- Node.js 24, TypeScript strict mode, ES modules.
- Express 5 (HTTP API), Zod (validation), `pg` (Postgres driver, pooled), BullMQ + ioredis (queues and Redis).
- Vitest (tests), ESLint with typescript-eslint (lint), tsx (run TypeScript in development).
- k6 for load tests (scripts in `load-tests/`).
- Postgres and Redis run locally in Docker (`docker-compose.yml`).
- Do not add any package that is not listed here. Ask first and say what it does.

## 4. Rules (breaking one means the task failed)

1. TypeScript strict mode. No `any`. No `@ts-ignore`. Never disable a check, test, or lint rule to make a build pass.
2. Validate every input with Zod before using it: request body, query, params, job payloads, and environment settings. Reject bad requests with 400.
3. Tests must pass with NO `.env` file and NO environment variables. Tests that need settings pass them in directly.
4. Real Postgres error shapes: when a database error is wrapped, keep the original `pg` error in `error.cause`. Code reads `error.cause.code` (for example `23505` unique violation). Tests use the same real shape (`{ cause: { code: "23505", ... } }`), never an invented one.
5. Never log secrets. Never log a full `DATABASE_URL`, `REDIS_URL`, token, password, or provider key. Error messages name the setting, never its value.
6. No secrets in the repo or the chat. Secrets live only in `.env` (git-ignored). Keep `.env.example` current with names only.
7. No commit and no push unless the developer asks. Work on branch `feat/relay-prototype`.
8. Only `src/lib/config.ts` reads `process.env`.
9. Never send the same notification twice. Duplicate protection must hold in the database (unique constraint), not only in memory or Redis.
10. Slow or unreliable work (provider calls) runs in BullMQ workers with exponential backoff and a failed list after a set number of attempts. Never call a provider inside the HTTP request.
11. Log every request with a request ID, route, response time, and result. Log every job attempt.
12. No `console.log` (use `src/lib/logger.ts`). No dead or commented-out code. Comments explain WHY.

## 5. How the work is arranged

```
relay/
  AGENTS.md
  .env.example          names only
  docker-compose.yml    project "relay", ports 5441 and 6391
  src/
    api/                Express app and routes (validate, call domain, respond)
    domain/             business rules (preferences, dedupe, channel choice)
    adapters/           one adapter per provider; only this folder knows provider shapes
    workers/            BullMQ queues and workers
    db/                 pool, migrations (SQL files), repositories (only place SQL runs)
    lib/                config, startup guard, logger, small helpers
  tests/                Vitest tests
  scripts/              verify.mjs and helper scripts
  docs/                 WORKFLOW.md, PROTOTYPE.md, proofs
  load-tests/           k6 scripts and report
```

Layer rules: routes never run SQL. Repositories are the only place SQL runs. Only `adapters/` knows a provider's data shape. Migrations are SQL files, one per change; never edit one that has already run.

## 6. Commands

- `npm run dev` (start the API with `.env`), `npm run build`, `npm run typecheck`, `npm run lint`, `npm test`.
- `docker compose up -d` (start Postgres and Redis).
- `npm run db:migrate` (apply new SQL migrations), `npm run db:seed` (demo client + 1,000 users; safe to re-run).
- `npm run worker:outbox` (outbox relay: moves pending outbox rows onto the BullMQ queue).
- `npm run worker:delivery` (delivery worker: chooses channels, claims each delivery, asks the provider's circuit breaker, calls FakePush/FakeEmail, retries with backoff, marks dead + dead letter after the last attempt; runs recovery at startup and every minute).
- Deliveries end `sent` or `dead`. API: `GET /v1/dead-letters`, `POST /v1/dead-letters/:id/retry` (own client only). `/health` shows breaker state.
- Drills: `tsx --env-file=.env scripts/proof-delivery.ts provider <fake-push|fake-email|all> <down|up>` switches a fake provider fully off/on. Only with `NODE_ENV=development` or `test` (missing = production = switch off).
- Redis down: the API keeps accepting; workers cannot fetch jobs; the circuit breaker fails CLOSED (no provider call) for jobs in hand.
- `npm run dev:reset` (LOCAL ONLY: empties notifications, outbox, deliveries, dead_letters, provider_calls, the queue, breakers and provider switches; keeps the seed; refuses unless localhost:5441 and localhost:6391). Run it before each proof or load test.
- API auth: `Authorization: Bearer <RELAY_DEV_API_KEY>`. `POST /v1/notifications` needs an `Idempotency-Key` header.
- `tsx --env-file=.env scripts/proof-no-duplicates.ts [--append]` (after `npm run dev:reset`, with no API/workers running): starts the whole system itself, sends 2,000 + 500 repeats, force-kills the relay and a worker, checks the database, writes `docs/proofs/phase-4-no-duplicates.txt`.
- `... proof-no-duplicates.ts --negative-control` runs the same checks with `UNSAFE_NO_DEDUPE=true` (dev/test only): must report FAIL; writes `docs/proofs/phase-4-negative-control.txt`. Never set `UNSAFE_NO_DEDUPE` anywhere else.
- Load test: `load-tests/README.md` (k6 `load-tests/accept-peak.js`, `scripts/load-sampler.ts`, `load-tests/sample-cpu.ps1`). `GET /health/pool` = API pool numbers without a DB call. `API_DB_POOL_SIZE` (default 10).
- Failure drills: `tsx --env-file=.env scripts/drills.ts <a|b|c|d|e> [--append]` (after `npm run dev:reset`, no API/workers running). Overview of everything: `docs/PROTOTYPE.md`.
- `node scripts/verify.mjs` runs everything once at the end of a task.

## 7. Output format (from docs/WORKFLOW.md)

Follow `docs/WORKFLOW.md` for every task. While building, run only targeted tests. Run `node scripts/verify.mjs` ONCE at the end. Finish every task with:

- The checklist (Met or Not met, with evidence).
- A summary of at most 8 lines in simple English: what was built, how to approach it, the task re-explained.
- The "Choices I made" list.
- One decision record in `docs/decisions/` ONLY if a new decision was made.
- A reminder to write a 3 to 4 line learning log entry in your own words.

## 8. When unsure

- Do not ask unless a real decision is missing. Otherwise pick the simplest option that follows these rules and list it under "Choices I made".
- Never start a later phase early. Never invent scope beyond the critical path.
- Never write a hack to get past a problem. Stop and explain it.
- If two rules conflict, stop and say exactly which lines conflict.
