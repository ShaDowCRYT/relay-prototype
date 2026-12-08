-- Deliveries that failed every retry, kept for a human to inspect or retry.
CREATE TABLE dead_letters (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL REFERENCES deliveries (id),
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- GET /v1/dead-letters lists newest first.
CREATE INDEX dead_letters_created_at_idx ON dead_letters (created_at DESC);
-- Retrying a dead letter looks up and checks rows for one delivery.
CREATE INDEX dead_letters_delivery_id_idx ON dead_letters (delivery_id);
