-- Phase 3b: retries, circuit breaker waits, and dead letter retry.
--
-- deliveries.next_attempt_at: a delivery that failed (or whose provider's circuit
-- breaker is open) stays 'pending' and may not be claimed again before this time.
-- From Phase 3b a delivery ends 'sent' or 'dead'; 'failed' is no longer written.
ALTER TABLE deliveries ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();

-- Replaced by the index below: "stuck" now means overdue by next_attempt_at, not old by updated_at.
DROP INDEX deliveries_pending_updated_at_idx;

-- Startup recovery looks for pending deliveries long overdue for their next try; partial so finished rows drop out.
CREATE INDEX deliveries_pending_next_attempt_idx ON deliveries (next_attempt_at) WHERE status = 'pending';

-- dead_letters.retried_at: set when a human retries it, so the same dead letter cannot be retried twice.
ALTER TABLE dead_letters ADD COLUMN retried_at timestamptz;
