-- Phase 3a: claiming a delivery, and provider-side idempotency.
--
-- deliveries.claimed_until: a short lease. A worker may only send a delivery it has
-- claimed, and only one worker can hold a live claim. If that worker dies, the claim
-- runs out and another worker may take over.
ALTER TABLE deliveries ADD COLUMN claimed_until timestamptz;

-- provider_calls now records what the (fake) provider was asked and what it answered:
--   idempotency_key:     the delivery id we sent as the provider's idempotency key
--   provider_message_id: the provider's id for the message it sent
--   outcome 'duplicate': the provider already sent a message for this key, so it did
--                        NOT send again and returned the original message id
-- provider_calls had no rows before Phase 3a (no worker wrote to it), so NOT NULL is safe.
ALTER TABLE provider_calls
  ADD COLUMN idempotency_key text NOT NULL,
  ADD COLUMN provider_message_id text;

ALTER TABLE provider_calls DROP CONSTRAINT provider_calls_outcome_check;
ALTER TABLE provider_calls
  ADD CONSTRAINT provider_calls_outcome_check
  CHECK (outcome IN ('success', 'failure', 'timeout', 'duplicate'));

-- The provider can record at most ONE successful send per idempotency key; also how it finds the original fast.
CREATE UNIQUE INDEX provider_calls_one_success_per_key
  ON provider_calls (provider, idempotency_key) WHERE outcome = 'success';
