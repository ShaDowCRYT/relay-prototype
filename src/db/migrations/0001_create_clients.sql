-- Client apps that send notifications through Relay.
-- We store only a hash of each API key, never the key itself.
CREATE TABLE clients (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  api_key_hash text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Every API request looks up its client by key hash; UNIQUE also stops two clients sharing a key.
CREATE UNIQUE INDEX clients_api_key_hash_key ON clients (api_key_hash);
