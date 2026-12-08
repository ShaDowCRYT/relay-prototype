-- One row per accepted notification request.
CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       uuid NOT NULL REFERENCES clients (id),
  user_id         text NOT NULL,
  idempotency_key text NOT NULL,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'accepted'
    CHECK (status IN ('accepted', 'queued', 'delivered', 'partially_delivered', 'failed', 'no_channels')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- The database itself refuses a second notification with the same key from the same client.
  -- Its index also makes "find the original by key" fast when a client retries.
  CONSTRAINT notifications_client_idempotency_key UNIQUE (client_id, idempotency_key)
);
