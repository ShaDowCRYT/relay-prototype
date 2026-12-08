-- One row per (notification, channel). This is where duplicate sends are stopped.
CREATE TABLE deliveries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id     uuid NOT NULL REFERENCES notifications (id),
  channel             text NOT NULL CHECK (channel IN ('push', 'email', 'sms', 'whatsapp')),
  status              text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'dead')),
  attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  provider_message_id text,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- At most one delivery per channel per notification, enforced by the database.
  -- Its index (notification_id first) also serves "list deliveries for this notification".
  CONSTRAINT deliveries_notification_channel_key UNIQUE (notification_id, channel)
);

-- On startup we look for deliveries stuck in pending too long; partial index keeps that scan tiny.
CREATE INDEX deliveries_pending_updated_at_idx ON deliveries (updated_at) WHERE status = 'pending';
