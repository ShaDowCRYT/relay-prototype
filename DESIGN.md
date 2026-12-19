# Relay: Design Document

Status: Sections 1 and 2 drafted (including 2.7). Sections 3 to 12 are a draft scaffold, with `[FILL]` markers for the author's own decisions, numbers and wording.

Estimates in this document are planning assumptions. They are not measured prototype results. Measured results are reported separately in the load test and failure drill reports.

---

## Section 1: Requirements

### 1.1 Functional requirements

- **Accept notification requests.** A client application sends a request containing its API key, an Idempotency-Key, the recipient's user ID, a title, a message body and optional additional data.
- **Check user preferences.** Before attempting delivery, Relay checks the recipient's notification settings, including enabled delivery channels and whether the recipient is within quiet hours based on their local time zone.
- **Support multiple delivery channels.** The prototype supports push notifications and email. The complete system should also support SMS and WhatsApp.
- **Retry failed deliveries.** When a provider fails to accept a notification, Relay retries delivery using progressively longer waiting periods.
- **Handle permanently failed deliveries.** If a delivery still fails after the allowed retries, it is saved as a dead letter. In the prototype dead letters are a database table; at larger scale a separate queue could replace it. Clients can view failed deliveries and request another attempt.
- **Track delivery status.** Clients can check a notification's status separately for each channel. For example, email can succeed while push fails.
- **Prevent duplicate processing.** Repeated client requests with the same Idempotency-Key must not create additional notifications. Relay also protects against duplicate delivery attempts caused by worker crashes or retries, using provider-supported idempotency wherever available.

### 1.2 Non-functional requirements

The following targets are design assumptions, not results already achieved by the prototype.

| Quality | Target |
|---|---|
| API response time | 95% of requests receive an acceptance response within 200 ms. This measures acceptance, not actual delivery. |
| Delivery latency | Under normal conditions, 95% of push and email notifications reach the provider within 5 seconds. During large broadcasts, delays of a few minutes are acceptable. |
| Availability | The acceptance API maintains 99.9% availability, which is about 8.8 hours of downtime per year. |
| Durability | Once the API returns HTTP 202, the notification survives an application server crash. Database failure is covered separately below. |
| Duplicate prevention | At most one provider-accepted send per notification and channel where provider idempotency is supported. |
| Consistency | Notification acceptance is strongly consistent through a database transaction. Delivery statuses update eventually as workers process jobs. |
| Cost efficiency | Start with the simplest infrastructure that meets requirements. Introduce more expensive or complex components only when workload requires them. |

**Database failure.** In the full design, the primary database replicates synchronously to a standby, so a notification that was acknowledged with 202 survives the loss of the primary. The prototype runs a single Postgres instance and does not cover this case.

**Duplicate prevention note.** Absolute exactly-once delivery cannot be promised across every external provider. A provider might accept a request and then time out before Relay receives confirmation. Without provider-side idempotency, a retry could result in a duplicate. The design minimises this risk rather than claiming to eliminate it.

### 1.3 Out of scope

- Notification templates and template management
- An administrative dashboard or user interface
- Analytics and reporting
- User-facing unsubscribe pages
- Billing and payment management
- Multi-region disaster recovery and failover
- Scheduled notifications
- Real SMS and WhatsApp integrations in the prototype

These can be considered in future versions.

---

## Section 2: Back-of-the-envelope estimates

Before choosing infrastructure, estimate the traffic Relay will handle. These calculations help identify likely bottlenecks in the database, queues and provider integrations.

### 2.1 Request rate

Assumption: Relay processes 50 million notification requests per day.

50,000,000 ÷ 86,400 ≈ 579 requests per second, so plan for about 580 per second on average.

Peak multiplier assumption: 10× the average.

580 × 10 = 5,800 requests per second at peak.

The 10× factor allows for sudden increases when clients send campaigns to many users. Section 2.7 tests this assumption against a very large broadcast.

If the real peak is 10 times higher than this estimate (about 58,000 requests per second), the system needs more API capacity, database partitioning and more queue-processing capacity. Database writes would likely become one of the first major bottlenecks.

### 2.2 Delivery estimates

Assumption: each notification uses an average of 1.3 delivery channels. Some notifications use email only, others use push and email together, and a smaller number use additional channels.

- 50 million × 1.3 = 65 million deliveries per day
- 65,000,000 ÷ 86,400 ≈ 752 deliveries per second on average
- 752 × 10 = 7,520 deliveries per second at peak

Retry assumption: each delivery generates an average of 1.15 provider attempts, to account for occasional retries.

- 7,520 × 1.15 = 8,648 provider calls per second at peak

Plan for about 8,650 provider calls per second at peak. The 1.15 figure is a planning assumption. My prototype measured about 1.5 calls per delivery, but it ran with an artificial 30% provider failure rate to stress the retry code. Real providers usually fail far less often. Replace 1.15 with the rate measured from real traffic or load tests.

### 2.3 Database writes at peak

For accepted notifications: one insert into notifications, one insert into outbox, and one update when the outbox row is marked published. That is about three writes per accepted notification.

- 5,800 × 3 = 17,400 writes per second

For deliveries: one insert when the delivery record is created, two updates as its status changes, and about 1.15 provider-call records. That is about 4.15 writes per delivery.

- 7,520 × 4.15 = 31,208 writes per second

Total: 17,400 + 31,208 = 48,608, about **49,000 row writes per second** at peak.

This is demanding for a single PostgreSQL instance, especially with indexes, transaction overhead and concurrent reads. For the full system, investigate table partitioning and write optimisation first, and shard only if a single database cannot meet throughput requirements. Sharding adds operational complexity, so benchmark and optimise before introducing it.

### 2.4 Storage estimates

Assumptions: average row sizes include a rough allowance for indexes. Daily records use the 50-million-request and 1.3-channels-per-notification estimates above.

| Table | Daily records | Size per row | Daily storage |
|---|---|---|---|
| Notifications | 50M | 0.5 KB | 25 GB |
| Deliveries | 65M | 0.25 KB | 16.25 GB |
| Provider calls | 74.75M | 0.15 KB | 11.2 GB |
| **Total** | | | **52.45 GB** |

52.45 GB per day × 365 ≈ 19.1 TB per year. This is before backups and replicas.

Storage strategy:

- Keep about 30 days of frequently accessed records in the primary database: 52.45 GB × 30 = 1,573.5 GB, about 1.57 TB.
- Move older notification and delivery records to cheaper archive storage.
- Delete published outbox rows after a short retention period, once processing and recovery requirements are met.
- Apply a retention policy to provider-call logs.

### 2.5 Network bandwidth

Assumption: an average incoming request and an average provider call each carry about 1 KB of payload.

- Incoming: 1 KB × 5,800 requests per second = 5.8 MB/s, about 46 Mbps
- Outgoing to providers: 1 KB × 8,650 calls per second = 8.65 MB/s, about 69 Mbps

These are payload estimates. Real network use will be higher because of HTTP headers, TLS overhead, responses and traffic between services.

### 2.6 Queue capacity during a provider outage

Scenario: an external provider stops accepting requests for five minutes while Relay keeps receiving notifications. At peak, Relay creates about 7,520 deliveries per second, and five minutes is 300 seconds.

- 7,520 × 300 = 2,256,000 pending jobs, about 2.26 million
- At about 1 KB per queued job: about 2.26 GB of queue memory

This is a worst case. It assumes every delivery goes to the failing provider. In practice only the deliveries for that provider's channel back up.

Provision enough queue memory for this backlog. Redis is not the source of truth. The database keeps durable delivery records, and Redis only distributes jobs temporarily. If Redis restarts, workers recover outstanding work from the database without losing accepted notifications.

### 2.7 Large-scale broadcast and fan-out

A major requirement for Relay is the ability to handle large broadcasts without forcing clients to make millions of individual HTTP requests.

For example, a client might want to send a notification to 5 million users at once. Sending that as 5 million separate API calls would put unnecessary pressure on the API servers and database. At the 5,800 per second peak, merely accepting 5,000,000 requests would take 5,000,000 ÷ 5,800 ≈ 862 seconds, about 14 minutes.

To solve this, I would introduce a dedicated broadcast endpoint:

`POST /v1/broadcasts`

The client sends one request containing the campaign details and an audience identifier. Relay validates the request, checks its Idempotency-Key, saves the campaign record and its corresponding outbox event in one PostgreSQL transaction, and returns HTTP 202 Accepted with a unique campaign ID.

**Fan-out processing**

After accepting the campaign, a background fan-out service retrieves the target audience and divides the recipients into smaller batches.

For this design I use batches of 1,000 recipients. A campaign targeting 5 million users therefore produces about 5,000 batch jobs.

The audience could come from a previously created segment, a list uploaded by the client, or an audience stored in Relay. I would use a stable audience snapshot so that membership does not change while a campaign is being processed.

The fan-out service publishes these batch jobs to Redis, where background workers consume them and create the individual notification and delivery records. A worker writes a batch's notifications and the work that triggers their delivery in one database transaction, so a crash cannot leave a notification saved without a job to deliver it.

**Delivery time estimate**

Using my earlier assumption of 1.3 delivery channels per notification:

- 5,000,000 × 1.3 = 6,500,000 deliveries
- 6,500,000 ÷ 7,520 deliveries per second ≈ 864 seconds, about 14.4 minutes

The broadcast endpoint reduces the number of HTTP requests the client must make, but it does not remove the delivery workload. The completion time stays around 14 minutes at the assumed capacity. Adding workers and increasing provider throughput could shorten it, subject to provider rate limits.

The 7,520 per second figure is the whole system's peak capacity, not spare capacity reserved for one campaign. If a broadcast arrives while normal traffic is also at peak, it only receives what is left. This is why transactional messages use a separate, higher-priority queue (see below).

**Where the workload waits**

- **PostgreSQL** stores the campaign record, outbox event, fan-out progress, checkpoints and delivery records. It remains the durable source of truth.
- **Redis** holds the batch jobs waiting for workers.

Rather than putting all 6.5 million individual delivery jobs into Redis at once (about 6.5 GB at roughly 1 KB per job), I queue about 5,000 batch jobs of 1,000 recipients each. Workers expand these batches into individual notifications and deliveries as they process them. This reduces queue overhead and gives Relay better control over how fast work enters the delivery pipeline.

**Crash recovery and duplicate prevention**

The fan-out service must recover if it crashes halfway through a campaign.

I keep a checkpoint in PostgreSQL recording which batches are complete. If the service crashes after processing 2.3 million recipients, it resumes from the last completed batch instead of starting again.

I also derive an idempotency key for every recipient from the campaign ID and user ID, for example `campaign_789 + user_123`. If a batch is accidentally processed twice, the database's unique constraint on (client_id, idempotency_key) prevents duplicate notification records.

The checkpoint helps the service resume efficiently, and idempotency protects against duplicate processing. Both are necessary.

**Queue priority and fairness**

A large broadcast must not prevent urgent notifications from being delivered. Transactional notifications and bulk campaign notifications use separate queues or priority levels. For example, a one-time password request uses a high-priority queue, while promotional campaigns use a bulk queue. Workers then prioritise time-sensitive messages instead of letting one campaign consume all processing capacity.

**Backpressure and provider limits**

The fan-out service must not generate jobs faster than workers and external providers can process them.

I limit the number of unfinished batches allowed in the queue. If queue depth exceeds a configured threshold, the fan-out service pauses job generation until workers reduce the backlog. I also enforce per-provider rate limits to avoid overwhelming providers or exceeding their API quotas.

**Campaign status tracking**

Clients can monitor a broadcast without making a request for every recipient:

`GET /v1/broadcasts/{campaign_id}`

The response returns the campaign status and delivery statistics:

- Total recipients
- Pending deliveries
- Successfully sent deliveries
- Failed deliveries
- Currently processing deliveries

Counting millions of delivery rows on every request would be slow, so the campaign row keeps counters that are updated as batches finish. A campaign is completed when all eligible delivery jobs reach a terminal state: successful delivery, permanent failure or cancellation. The response distinguishes provider acceptance from confirmed recipient delivery.

**Key design decision:** the broadcast endpoint accepts the campaign, the fan-out service distributes the workload, Redis manages batch processing, and PostgreSQL provides durability, checkpoints and duplicate protection. Separate queues and backpressure keep large campaigns from harming urgent notifications.

**Patterns used here:** Fan-out (one campaign becomes many deliveries) and Outbox (the campaign and its event are saved together).

---

**HTTP 202 note.** A 202 response confirms that Relay accepted the request for processing. It does not mean the notification has been delivered. Delivery progress is tracked separately for each channel.

---

> **DRAFT SCAFFOLD for Sections 3 to 12.** Facts below come from the prototype and its proof files. `[FILL]` marks things only the author can decide or measure. Rewrite everything in your own words before submitting.

## Section 3: API design

All endpoints except `/health` and `/health/pool` need the header `Authorization: Bearer <api key>`. Only a hash of the key is stored. All inputs are validated with Zod, and unknown fields are rejected.

| Method and path | Purpose | Request | Success | Errors |
|---|---|---|---|---|
| POST /v1/notifications | Accept one notification | Header `Idempotency-Key` (required, up to 255 chars, no spaces). Body: `userId`, `title`, `body`, optional `data` (text values only) | 202 with notification id. A repeat of the same key returns the same 202 plus `Idempotent-Replayed: true` | 400 invalid body or key, 401 bad key, 422 same key with a different body |
| GET /v1/notifications/{id} | Status and per-channel deliveries | none | 200 | 400 not a UUID, 401, 404 (also when it belongs to another client) |
| GET /v1/dead-letters | List this client's dead letters | none | 200 | 401 |
| POST /v1/dead-letters/{id}/retry | Give a dead delivery a fresh set of attempts | none | 202 | 401, 404 (another client's id), 409 (already retried) |
| GET /health | Liveness and dependency state, including each provider's circuit breaker state | none | 200 | 503 when the database is unreachable |
| GET /health/pool | The API's database connection pool (size, max, idle, waiting), without any database call | none | 200 | none |

Design-only endpoints (not in the prototype):

| Method and path | Purpose |
|---|---|
| POST /v1/broadcasts | Accept one campaign for an audience (see 2.7) |
| GET /v1/broadcasts/{campaign_id} | Campaign status and counters |
| PUT /v1/users/{id}/preferences | Update a user's channels, quiet hours and time zone |

**Idempotency.** A client must send an Idempotency-Key on every POST. The database rule UNIQUE(client_id, idempotency_key) decides races, so 20 simultaneous identical requests create one notification. A reused key with a different body returns 422 because silently returning the old result would hide a client bug.

**Rate limiting.** `[FILL]` The prototype has no rate limiter. Say where a 429 response would be added in the full design and what limit you would choose per client.

## Section 4: Data model

Single PostgreSQL database in the prototype. Columns below are checked against migrations 0001 to 0010.

| Table | Purpose | Key columns |
|---|---|---|
| clients | Apps that send through Relay | id, name, api_key_hash, created_at |
| user_preferences | Channel flags, quiet hours, time zone | primary key (client_id, user_id); push, email, sms, whatsapp; quiet_hours_start, quiet_hours_end (both set or both empty); time_zone (default UTC); updated_at |
| notifications | One row per accepted request | id, client_id, user_id, idempotency_key, payload (jsonb), status (accepted, queued, delivered, partially_delivered, failed, no_channels), created_at |
| outbox | Events waiting to be published to the queue | id, notification_id (unique), status (pending, published, failed), attempts, next_attempt_at, last_error, created_at, published_at |
| deliveries | One row per notification and channel | id, notification_id, channel (push, email, sms, whatsapp), status (pending, sent, dead; "failed" is allowed but no longer written), attempts, provider_message_id, last_error, claimed_until, next_attempt_at, created_at, updated_at |
| dead_letters | Deliveries that used all attempts | id, delivery_id, reason, created_at, retried_at |
| provider_calls | Every call to a provider, for counting | id, delivery_id, provider, outcome (success, failure, timeout, duplicate), idempotency_key, provider_message_id, created_at |

Relationships: notifications 1 to many deliveries, deliveries 1 to many provider_calls, deliveries 1 to 0 or 1 dead_letters, notifications 1 to 1 outbox.

Constraints and indexes, and why each exists:

| Constraint or index | Why |
|---|---|
| UNIQUE(client_id, idempotency_key) on notifications | One notification per client key, enforced by Postgres even if the code has a bug |
| UNIQUE(notification_id, channel) on deliveries | One delivery per channel per notification |
| UNIQUE(notification_id) on outbox | Exactly one outbox event per notification |
| UNIQUE index on clients(api_key_hash) | Every request looks up its client by key hash; also stops two clients sharing a key |
| `outbox_pending_next_attempt_idx` on outbox(next_attempt_at) WHERE status = 'pending' (migration 0008; replaced the created_at index from 0004) | The relay claims pending rows that are due, soonest first; published and failed rows drop out, so it stays small |
| `deliveries_pending_next_attempt_idx` on deliveries(next_attempt_at) WHERE status = 'pending' (migration 0010; replaced the updated_at index from 0005) | Finds due and stuck deliveries without scanning sent rows (the vast majority) |
| `provider_calls_one_success_per_key`: UNIQUE on provider_calls(provider, idempotency_key) WHERE outcome = 'success' (migration 0009) | Lets the fake provider record at most one success per idempotency key |
| Index on provider_calls(delivery_id) | Counting calls per delivery without scanning the whole table |
| Indexes on dead_letters(created_at DESC) and dead_letters(delivery_id) | Listing newest first, and checking one delivery's dead letters on retry |
| CHECK constraints on status, channel and outcome columns | A typo such as "delivred" is rejected by Postgres |

`[FILL]` Add one line on partitioning by day for notifications, deliveries and provider_calls (cheap archive by dropping old partitions, from Section 2.4).

## Section 5: High-level architecture

```mermaid
flowchart LR
  C[Client apps] --> LB[Load balancer]
  LB --> API[API servers]
  API -->|one transaction| PG[(PostgreSQL: notifications, outbox, deliveries, dead_letters, provider_calls)]
  PG --> RELAY[Outbox relay workers]
  RELAY --> Q[(Redis: BullMQ queues, breaker state)]
  Q --> W[Delivery workers]
  W --> STRAT[Strategy: channels, quiet hours]
  W --> AD[Adapters]
  AD --> PUSH[Push provider]
  AD --> EMAIL[Email provider]
  W --> PG
  W -.breaker, retry.-> Q
  FAN[Fan-out service: design only] --> Q
  API -.broadcast: design only.-> FAN
```

Data flow in words:
1. A client posts a notification. The API saves it and an outbox row in one transaction and answers 202.
2. The relay reads pending outbox rows (`FOR UPDATE SKIP LOCKED`), publishes a job to Redis and marks the row published.
3. A delivery worker asks the Strategy which channels to use, claims each delivery in the database, and sends through the Adapter with the delivery id as the provider's idempotency key.
4. Failures retry with backoff. A circuit breaker (state in Redis) stops calls to an unhealthy provider. After the last attempt the delivery is marked dead and saved as a dead letter.
5. `[FILL]` Add the other pieces you would add in the full design: read replica, standby database, high-availability Redis, separate queues for transactional and bulk messages.

## Section 6: Deep dives

Pick three. Suggested: duplicate prevention, the outbox and crash recovery, and provider outage. The broadcast fan-out (2.7) can replace one of them.

### 6.1 Preventing duplicate sends
Layers, each with one job:
- Idempotency key plus the unique rule: one notification per client key.
- Job id equals notification id in the queue: one job per notification while the job is retained (finished jobs are kept 1 day, failed 7 days).
- UNIQUE(notification_id, channel): one delivery row per channel.
- A short claim (lease) on the delivery row so only one worker sends at a time.
- The delivery id passed as the provider's idempotency key, so a repeat call after a crash returns "duplicate" instead of sending again.

Honest limit: exactly-once to an outside provider is impossible. A provider can send and then time out before we hear back. Relay gives at-least-once calls, at-most-once send where the provider supports idempotency keys. Providers without that support can produce one real duplicate after a crash in that window.

Evidence: `docs/proofs/phase-3a-delivery.txt` (16 deliveries caught mid-send in a worker kill, each with exactly one real send) and `docs/proofs/phase-4-no-duplicates.txt` (two runs of 2,000 notifications with the relay and a worker force-killed, 0 duplicates). Negative control, `docs/proofs/phase-4-negative-control.txt`: the same proof run with the provider ignoring idempotency keys and the worker's claim switched off reported FAIL (6 deliveries really sent twice), and passed again with both switched back on. So the duplicate checks can really see double sends.

### 6.2 The outbox and crash recovery
`[FILL]` In your words: the problem (saved but never queued), the fix (save the event in the same transaction), the relay, `SKIP LOCKED`, at-least-once publishing and why the layers above catch repeats, the 5-second Redis publish timeout, and the poison-row cap. Evidence: `docs/proofs/phase-2-accept-outbox.txt` (relay force-killed with 625 of 3,000 published; after restart it published the other 2,375: 0 pending, 3,000 published, 3,000 jobs). Facts for your words: the publish to Redis times out after 5 seconds; a row that keeps failing is pushed back (1 s, 2 s, 4 s, up to 60 s) and marked failed after 20 attempts by default (`OUTBOX_MAX_ATTEMPTS`). Known limit: the relay holds row locks while it talks to Redis, which is fine at this size and would change at 5,800 per second (claim first, publish after, or batch).

### 6.3 Provider outage
`[FILL]` Use your Interview question 5 answer: 202 keeps working, deliveries wait with a due time in Postgres and delayed jobs in Redis, the breaker opens, waiting does not use up attempts, a 60-second sweeper rebuilds the queue, half-open test calls, draining needs spare capacity, optional expiry for time-sensitive messages. Evidence so far: `docs/proofs/phase-3b-breaker-provider-down.txt` (both providers down for 45 seconds: the breakers opened, provider calls grew by only about 1 per provider every 10 seconds, all 528 deliveries waited without using attempts and were sent after recovery, 0 dead). The full 5-minute outage is Phase 5b drill (d).

## Section 7: Design patterns

| Pattern | In the code? | Where | Why |
|---|---|---|---|
| Outbox | Yes | notifications-repository.ts, outbox-repository.ts, outbox-relay.ts | A crash between "saved" and "queued" cannot lose a notification |
| Strategy | Yes | channel-strategy.ts | Chooses channels from preferences, quiet hours and the user's time zone |
| Adapter | Yes | channel-adapter.ts, fake-provider.ts | One send() interface over interchangeable providers. It is also what made fake failing providers, and so every drill, possible |
| Retry with exponential backoff | Yes | retry-policy.ts | Growing waits with jitter so a struggling provider is not flooded |
| Circuit breaker | Yes | circuit-breaker.ts | Stops calling an unhealthy provider and tests it again after a pause. State is shared through Redis |
| Fan-out | Design only | Section 2.7 | One campaign becomes many deliveries |

`[FILL]` Add your answer to Interview question 4: which pattern you would remove first (Strategy) and which you would defend (Outbox).

## Section 8: Scaling plan

`[FILL]` Define what "users" means here (client apps, or recipients). For each stage say what you add, why not earlier, and what would tell you it is time.

| Stage | What exists | What you add | Why not earlier |
|---|---|---|---|
| 1,000 users | `[FILL]` | `[FILL]` | `[FILL]` |
| 100,000 users | `[FILL]` | `[FILL]` | `[FILL]` |
| 10 million users | `[FILL]` | `[FILL]` | `[FILL]` |

Facts to build on: the prototype measured about 150 to 200 accepted requests per second on one laptop within the 200 ms p95 target (Phase 5a). Requests queued first at the API's database connection pool, and the root cause was 5 round trips and 2 commits per request with slow commit flushing. Delivery workers sharing the database slowed accepting by about 70%. The first optimisation is fewer round trips and commits per request. Do not assume the system scales in a straight line, because the database is the bottleneck.

## Section 9: Caching, replication and sharding

`[FILL]` What you cache: for example API key lookups (measured at 1.1 ms in the prototype, so low value), user preferences. What you never cache: idempotency decisions, delivery status that decides whether to send, anything that must be exact. Say why for each.

Replication: synchronous standby so an acknowledged 202 survives losing the primary, at the cost of write latency (state the trade-off). Read replicas for status reads. Redis high availability (a soft dependency, since the database can rebuild the queue).

Sharding: `[FILL]` your shard key (client_id keeps one client's data together; user_id spreads load better) and its hot shard risk (one very large client). Reminder from Section 2.3: partition and optimise first, shard only if one database cannot meet throughput.

## Section 10: Failure modes

Results come from the proof files in `docs/proofs/` (drills: `phase-5b-failure-drills.txt`). No predictions were written before the drills, so the fifth column records what actually surprised me, written after the drills.

| # | Failure | Detection | Handling | What surprised me | Result |
|---|---|---|---|---|---|
| 1 | PostgreSQL primary down | `/health` returns 503, errors in API logs | API returns clean 503, clients retry with the same key, standby promoted in the full design | The first test crashed the API process: an unhandled pg pool "error" event ("terminating connection due to administrator command"). Fixed before the drill. Also, the circuit breakers opened although the providers were healthy, because the fake provider writes its call log to the database, so a database error inside a send counted as a provider failure | Drill (e), Postgres stopped 30 s under load: 3,200 clean 503s, `/health` 503, the API never crashed; the client retried all 3,200 with the same key and got 202; 9,000 notifications for 9,000 keys; 6,090 worker job errors retried by BullMQ; 0 pending, max 1 real send per delivery |
| 2 | Redis down | Publish timeout (5 s), breaker state unavailable | API keeps returning 202, outbox rows stay pending, work rebuilt from Postgres on recovery | `[FILL]` | Drill (c), Redis stopped 60 s under load: every request still got 202 and `/health` stayed 200; the outbox grew from 0 to 6,113; provider calls froze at 2,601: the breaker fails CLOSED (refuses to call when it cannot read its state) and workers cannot fetch jobs; caught up 221 s after Redis returned; 11,999 of 11,999 accepted, 0 duplicates |
| 3 | Email provider down for 5 minutes | Breaker opens after repeated failures | Deliveries wait, waiting does not use attempts, drain after recovery | Breaker stampede: jobs waiting on an open breaker all wake at the same moment, find it still open and sleep again: 165,689 re-runs in 5 minutes. No provider calls were wasted, but it costs CPU and Redis work | Drill (d), both providers down 5 real minutes: provider calls went 1,718 to 1,785 (one test call per provider every ~8 s); 0 deliveries died during the outage; all waiting deliveries sent after recovery; 48 died afterwards from the normal 30% random failures; 0 duplicates |
| 4 | Provider sends then times out | Timeout with no answer | Retry with the same idempotency key, provider answers "duplicate", counted as success | `[FILL]` | `phase-3b-redis-down-and-switch-gate.txt` run 2 (answers close to the 2 s timeout): 133 deliveries retried after a timeout got "duplicate" and were marked sent, one real send each. Limit found: 1 delivery timed out on all 5 attempts and was marked dead although it was delivered once |
| 5 | Delivery worker crashes mid-send | Stalled job, expired lease | Another worker reclaims the job after the lease, dedupe layers stop a second send | `[FILL]` | `phase-3a-delivery.txt`: 16 deliveries caught mid-send, each answered "duplicate" on retry, one real send each. `phase-4-no-duplicates.txt`: worker force-killed in every run, max 1 real send per delivery. Drill (a), worker force-killed mid-run under load: 6,000 of 6,000 accepted, 10,401 deliveries, 0 pending, 2 repeat calls answered "duplicate", max 1 real send |
| 6 | Outbox relay crashes | Pending outbox rows growing | Restart resumes from pending rows, nothing lost | `[FILL]` | `phase-2-accept-outbox.txt`: killed with 625 of 3,000 published; after restart 0 pending, 3,000 published, 3,000 jobs |
| 7 | Outbox row that always fails to publish (poison row) | Attempts counter | Pushed back with growing waits; marked failed after 20 attempts by default (`OUTBOX_MAX_ATTEMPTS`); does not block other rows | `[FILL]` | `phase-2-poison-retention-reset.txt` (cap set to 3 for the proof): retried after ~1 s and ~2 s, failed at attempt 3, the 2 rows behind it published on the next poll |
| 8 | API server crashes | Load balancer health check fails | Other instances take over, idempotency makes retries safe | `[FILL]` | `[FILL]` |
| 9 | Queue backs up (broadcast) | Queue depth, outbox pending | Backpressure on fan-out, separate bulk queue | `[FILL]` | `phase-5a-load-test.txt` run 2: Redis queue peaked at 2,463 waiting jobs; everything delivered 92 s after the load stopped; 0 pending, 0 duplicates |
| 10 | Database connection pool exhausted | Pool waiting count (`/health/pool`) | Requests queue, then time out | `[FILL]` | `phase-5a-load-test.txt`: at a steady 400/s, 127 requests waiting on average with pool 10; up to 3,436 with workers running; pool 40 removed the wait but did not raise throughput |
| 11 | Provider returns failures at 50% | Failure rate, retry counts | Retries with backoff, breaker, dead letters | The same breaker stampede at a smaller scale: 33,065 re-runs, because five failures in a row are common at 50% | Drill (b): 527 of 10,401 deliveries dead (5.1%, matching 0.55^5 for 50% failures plus 5% timeouts), each after 5 attempts with a dead letter; 5,258 sent only after retries; 22,099 provider calls; finished 234 s after the load; 0 duplicates |
| 12 | Duplicate client requests | Idempotent-Replayed header | Same answer returned, no second notification | `[FILL]` | `phase-2-accept-outbox.txt`: 20 racing requests with one key created 1 notification. `phase-4-no-duplicates.txt`: 2,500 requests (500 repeats) created 2,000 notifications in every run |
| 13 | Whole region offline | Out of scope | Not handled in this design | `[FILL]` | not tested |

## Section 11: Trade-offs

At least five. Suggested, with what was given up:

1. At-least-once delivery with dedupe, instead of "exactly-once". Gave up: a guarantee for providers without idempotency keys.
2. Two commits and five round trips per accepted request for clarity and safety. Gave up: raw accept speed (about 150 to 200 per second on the prototype machine). Fewer commits is the first optimisation.
3. Kept synchronous commit on. Turning it off made the median accept time 5 times faster in an experiment, but then "202 means saved" would no longer be true. Gave up: speed.
4. Synchronous replication in the full design. Gave up: write latency, in exchange for acknowledged writes surviving a primary failure.
5. Quiet hours hold push but email still goes. Gave up: strict quiet hours, because email does not buzz the phone.
6. The relay keeps row locks while it publishes to Redis. Gave up: scale at very high rates. Fine at prototype size.
7. A timeout counts as "not sent" and is retried with the same key. Gave up: simplicity, in exchange for never losing a send.
8. The circuit breaker fails closed: when it cannot read its state (Redis down) it refuses to call the provider instead of guessing. Gave up: delivery pauses while Redis is down (drill (c) caught up 221 s after Redis returned), in exchange for never hammering a provider that might itself be down.

**Lesson from drill (e).** The breaker should count only real provider failures. In the prototype it counted every error thrown inside a send, so a database outage opened the breakers although the providers were healthy. In the full design, Relay's own infrastructure errors (database, Redis) are kept separate from provider errors and never open a provider's breaker.

Decision records behind these: `docs/decisions/0001-idempotent-accept-and-outbox-relay.md`, `0002-delivery-dedupe-and-quiet-hours.md`, `0003-retry-breaker-dead-letters.md`, `0004-negative-control.md`.

`[FILL]` Keep at least five, in your words.

## Section 12: Rough cost at 100,000 users

`[FILL]` Needs real, current prices from provider pricing pages, cited with links and the date you read them. List the parts first: API servers, workers, PostgreSQL with a standby, Redis, load balancer, storage and backups, monitoring. Then look up each price, show the working (units times price), and give a monthly total. Define what 100,000 users means in notifications per day before pricing anything. Do not use prices from memory.
