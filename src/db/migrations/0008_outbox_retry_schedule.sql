-- Stops one "poison" outbox row (one that fails to publish every time) from
-- blocking every row behind it, and stops it retrying forever.
--   next_attempt_at: a failed row is pushed back with a growing delay, so the
--                    relay works on other rows meanwhile.
--   last_error:      why the last publish failed (short message, no secrets).
--   status 'failed': the row gave up after the maximum number of attempts.

ALTER TABLE outbox
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_error text;

ALTER TABLE outbox DROP CONSTRAINT outbox_status_check;
ALTER TABLE outbox
  ADD CONSTRAINT outbox_status_check CHECK (status IN ('pending', 'published', 'failed'));

-- Replaced by the index below: the relay now orders by next_attempt_at, not created_at.
DROP INDEX outbox_pending_created_at_idx;

-- The relay claims "pending rows that are due, soonest first"; partial so published and failed rows drop out.
CREATE INDEX outbox_pending_next_attempt_idx ON outbox (next_attempt_at) WHERE status = 'pending';
