-- Every call Relay makes to a (fake) provider, success or not.
-- Lets the proof compare real provider calls against deliveries.
CREATE TABLE provider_calls (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id uuid NOT NULL REFERENCES deliveries (id),
  provider    text NOT NULL,
  outcome     text NOT NULL CHECK (outcome IN ('success', 'failure', 'timeout')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- The proof counts calls per delivery (and joins to deliveries); without this it scans the whole table.
CREATE INDEX provider_calls_delivery_id_idx ON provider_calls (delivery_id);
