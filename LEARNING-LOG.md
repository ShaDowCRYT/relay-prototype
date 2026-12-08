# Learning log

Explain-back rule: after AI helps me build something, I close the chat and explain it here in my own words.

## Phase 0: Setup and startup guard

Phase 0 set up Relay's backend with TypeScript, Express, PostgreSQL, Redis, testing tools, and GitHub Actions for automatic checks.

A startup guard was added to prevent Relay from connecting to or accidentally damaging databases and Redis services belonging to other projects.

The guard also blocks URLs without a specified port because they automatically use default ports that may belong to another project.

The error messages show which environment setting is wrong without revealing the full URL, which could contain a password. All 11 tests passed, and a real test confirmed that the server stops when a blocked port is used.

## Phase 1: Database

Phase 1 built Relay's database foundation with seven tables for clients, user preferences, notifications, deliveries, and failed requests. Migration and seed scripts were also added to create and populate the database safely without duplicates.

Important rules were placed in the database to prevent duplicate notifications and invalid statuses, even if the application code makes a mistake. Partial indexes were added to help workers quickly find pending jobs without scanning unnecessary records.

The API key is stored as a hash instead of plain text to prevent attackers from using it if the database is exposed.

All checks passed: seven migrations, 1,000 test users seeded, and 33 automated tests passed.

## Phase 2: Accept API and outbox

Phase 2 added the notification API and background worker to Relay. Client apps can now send notifications securely using API keys, while the system validates requests and prevents duplicate submissions using idempotency keys.

The outbox pattern was introduced to ensure notifications are not lost if the worker crashes. It saves the notification and delivery instruction together, allowing unfinished jobs to be processed again after a restart.

The system uses at-least-once delivery with deduplication instead of promising exactly-once delivery. Database rules prevent duplicate deliveries, while failed jobs are delayed and moved aside so they don't block other notifications.

Testing with real PostgreSQL and Redis confirmed that 20 simultaneous requests created only one notification, all 3,000 jobs were eventually published after a worker restart, and 71 automated tests passed.

## Phase 3a: Delivery worker

Phase 3a added a delivery worker that takes notifications from the queue and sends them through push or email providers. It checks each user’s notification preferences and quiet hours using their own time zone. During quiet hours, push notifications wait until morning, while emails can still be sent.

The system uses three protections to prevent duplicate messages. The database allows only one delivery record per channel, a 15-second claim (lease) ensures that only one worker handles a delivery at a time, and an idempotency key tells the provider not to send the same message twice. Exactly-once delivery cannot be guaranteed because a worker might crash after the provider sends a message but before Relay records that it was sent. These protections mean there may be repeated calls to the provider, but not repeated sends.

Testing with real PostgreSQL and Redis confirmed that 1,000 notifications followed user preferences without duplicate delivery records. Even after a worker was force-killed during delivery, all 16 messages that had been sent but not recorded were recognised as duplicates when retried. No extra messages were sent, and all 97 automated tests passed.

## Phase 3b: Retry, circuit breaker, dead letters

Phase 3b improved Relay by adding retries, a circuit breaker, dead letters, and automatic recovery. When a message fails, Relay retries it after gradually increasing delays, with a little random variation (jitter). This prevents repeated failures from overwhelming a provider and stops thousands of messages from retrying at the same time.

The circuit breaker protects Relay and its providers when a service is down. After five consecutive failures, it pauses calls for 10 seconds before allowing one test call. While the breaker is open, messages remain pending and their attempts are not used up because they haven't actually been sent. This gives the provider time to recover without wasting message retries.

Messages that still fail after five attempts are moved to dead letters instead of being discarded. This allows clients to review and retry them later, while keeping each client's messages private. Relay also automatically checks for unfinished work when a worker starts and every minute, so messages aren't lost if the worker crashes.

Real testing showed that all 2,000 notifications were either sent or moved to dead letters, with none stuck or sent twice. When both providers were unavailable, the circuit breakers reduced unnecessary calls, and all 528 waiting deliveries were sent after the providers recovered. All 128 automated tests passed.

