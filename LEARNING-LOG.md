# Learning log

Explain-back rule: after AI helps me build something, I close the chat and explain it here in my own words.

## Phase 0: Setup and startup guard

Phase 0 set up Relay's backend with TypeScript, Express, PostgreSQL, Redis, testing tools, and GitHub Actions for automatic checks.

A startup guard was added to prevent Relay from connecting to or accidentally damaging databases and Redis services belonging to other projects.

The guard also blocks URLs without a specified port because they automatically use default ports that may belong to another project.

The error messages show which environment setting is wrong without revealing the full URL, which could contain a password. All 11 tests passed, and a real test confirmed that the server stops when a blocked port is used.

