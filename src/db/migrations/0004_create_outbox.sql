-- Outbox: written in the same transaction as the notification, so a crash
-- can never leave a saved notification without its "please deliver" event.
CREATE TABLE outbox (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL REFERENCES notifications (id),
  status          text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'published')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  -- Exactly one outbox event per notification.
  CONSTRAINT outbox_notification_id_key UNIQUE (notification_id)
);

-- The relay polls "oldest pending rows first"; a partial index stays small because published rows drop out.
CREATE INDEX outbox_pending_created_at_idx ON outbox (created_at) WHERE status = 'pending';
