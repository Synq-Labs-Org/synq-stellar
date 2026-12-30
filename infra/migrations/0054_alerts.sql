-- Alerts on a member's own devices. Nothing here moves, signs or changes money, and nothing else reads these tables:
-- what sends an alert is read from other tables by the alerts worker, so no other write can fail because of an alert.

-- One device's push address, tied to the session that asked for it. Signing out revokes the session, and the row goes.
CREATE TABLE push_subscriptions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session    hash32 NOT NULL REFERENCES sessions ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users,
  endpoint   text NOT NULL UNIQUE CHECK (length(endpoint) <= 2000),
  p256dh     text NOT NULL CHECK (length(p256dh) <= 100),
  auth       text NOT NULL CHECK (length(auth) <= 40),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_subscriptions_user ON push_subscriptions (user_id);

-- The kinds a member wants. No row means the usual ones. Security alerts have no switch.
CREATE TABLE alert_preferences (
  user_id  uuid PRIMARY KEY REFERENCES users,
  money    boolean NOT NULL,
  votes    boolean NOT NULL,
  goals    boolean NOT NULL,
  messages boolean NOT NULL
);

-- One thing to tell one member, said once. It holds no amount and no message text; the words are made when it is sent.
CREATE TABLE alerts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users,
  event        text NOT NULL CHECK (length(event) <= 40),
  dedupe       text NOT NULL CHECK (length(dedupe) <= 200),
  actor_id     uuid REFERENCES users,
  group_id     uuid REFERENCES groups,
  label        text CHECK (length(label) <= 80),
  -- A test goes to the one device that asked.
  subscription uuid REFERENCES push_subscriptions ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expanded_at  timestamptz,
  -- Whether it was sent and counts toward the member's hourly most.
  counted      boolean NOT NULL DEFAULT false,
  UNIQUE (user_id, dedupe)
);
CREATE INDEX alerts_waiting ON alerts (created_at) WHERE expanded_at IS NULL;

CREATE TABLE alert_deliveries (
  alert_id     uuid NOT NULL REFERENCES alerts ON DELETE CASCADE,
  subscription uuid NOT NULL REFERENCES push_subscriptions ON DELETE CASCADE,
  attempts     int NOT NULL DEFAULT 0,
  next_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (alert_id, subscription)
);
CREATE INDEX alert_deliveries_due ON alert_deliveries (next_at);

-- A linked wallet's restore of its member's archived data, noted before it is sent, so that nothing is paid or sent a
-- second time while it may still land (apps/api/src/wake).
CREATE TABLE wake_sends (
  tx_hash      hash32 PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users,
  until        timestamptz NOT NULL
);
CREATE INDEX wake_sends_user ON wake_sends (user_id);
