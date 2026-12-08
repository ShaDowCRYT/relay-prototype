-- Which channels each end user wants, per client app.
-- user_id is the client's own user ID (text), so Relay does not own a users table.
CREATE TABLE user_preferences (
  user_id           text NOT NULL,
  client_id         uuid NOT NULL REFERENCES clients (id),
  push              boolean NOT NULL DEFAULT true,
  email             boolean NOT NULL DEFAULT true,
  sms               boolean NOT NULL DEFAULT false,
  whatsapp          boolean NOT NULL DEFAULT false,
  -- Quiet hours are optional. Both ends are set together or both are empty.
  quiet_hours_start time,
  quiet_hours_end   time,
  -- Quiet hours mean nothing without the user's time zone (IANA name, e.g. Africa/Lagos).
  time_zone         text NOT NULL DEFAULT 'UTC',
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- The primary key index is how the delivery worker finds one user's preferences.
  PRIMARY KEY (client_id, user_id),
  CONSTRAINT quiet_hours_both_or_neither
    CHECK ((quiet_hours_start IS NULL) = (quiet_hours_end IS NULL))
);
