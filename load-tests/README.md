# Relay load tests (k6)

`accept-peak.js` sends `POST /v1/notifications` with a **new Idempotency-Key on every request**,
so every request creates a real notification. Default plan (ramping arrival rate, requests per second):

| Stage | Length | Target |
|---|---|---|
| warm-up | 30 s | 50/s |
| ramp | 120 s | up to `PEAK_RPS` |
| hold | 30 s | `PEAK_RPS` |
| ramp-down | 20 s | 0 |

`PEAK_RPS` defaults to **5800**, the design peak in `DESIGN.md` §2.1 (50M/day, ~580/s average, ×10).

Thresholds (design targets, `DESIGN.md` §1.2): errors under 1%, p95 under 200 ms, checks over 99%,
and no dropped iterations (k6 could not send on time because the server was too slow).
Each request is tagged with the target rate at the moment it was sent (`band`), so the summary
shows latency per load level.

## Run it

k6 does not read `.env`, so load it into the shell first (Git Bash). Stop any API/workers first.

```bash
npm run dev:reset
```

```bash
node --env-file=.env --import tsx src/index.ts
```

In a second terminal (add the outbox relay and delivery workers too for a full-pipeline run):

```bash
set -a; . ./.env; set +a; k6 run -e PEAK_RPS=5800 -e RUN_ID=my-run -e SUMMARY_FILE=load-tests/results/summary.json load-tests/accept-peak.js
```

One steady load level instead of the ramp (used to diagnose):

```bash
set -a; . ./.env; set +a; k6 run -e MODE=constant -e RATE=250 -e DURATION=30s -e RUN_ID=steady load-tests/accept-peak.js
```

## Watching the system while it runs

```bash
npx tsx --env-file=.env scripts/load-sampler.ts samples.csv --max-seconds 300
```

Every 2 s: accepted per second, outbox pending, queue depth, deliveries, Postgres connections
and wait events, the API's pool waiters (from `GET /health/pool`), commits and rows per second.
Add `--until-idle` to keep sampling until every delivery is finished.

```bash
powershell -NoProfile -ExecutionPolicy Bypass -File load-tests/sample-cpu.ps1 -Out cpu.csv -Seconds 300
```

CPU and memory every 5 s for node, k6 and the Docker VM (Windows).

## Settings worth knowing

- `API_DB_POOL_SIZE` (default 10): database connections the API may hold.
- `DELIVERY_CONCURRENCY` (default 10): jobs each delivery worker runs at once.
- `scripts/bench-accept-cost.ts`: the cost of one accepted request with no load.

Results and the written report: `docs/proofs/phase-5a/` and `docs/proofs/phase-5a-load-test.txt`.
