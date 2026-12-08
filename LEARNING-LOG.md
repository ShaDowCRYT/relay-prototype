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

