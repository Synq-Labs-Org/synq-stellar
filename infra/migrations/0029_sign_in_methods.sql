-- Signing in by email or by an outside wallet, beside passkeys. A member stays one row in `users`, whatever they sign in
-- with. Only additions: no existing row changes, and passkeys stay in `credentials`. None of this is authority over money.
SET LOCAL lock_timeout = '5s';

-- What a session was started with, for the member's own list. Sessions from before this were all started with a passkey.
ALTER TABLE sessions ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE sessions ADD COLUMN method text NOT NULL DEFAULT 'PASSKEY' CHECK (method IN ('PASSKEY','EMAIL','WALLET'));
ALTER TABLE sessions ADD COLUMN platform text CHECK (length(platform) <= 40);
ALTER TABLE sessions ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX sessions_id ON sessions (id);
CREATE INDEX sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;

-- `lookup` finds the member: a keyed hash of the email address, or a hash of network, epoch and wallet address. The email
-- address itself is only stored sealed. A wallet here signs its member in; it is not thereby a source of funds
-- (`wallet_bindings`) nor a signer of any account.
CREATE TABLE login_methods (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  kind text NOT NULL CHECK (kind IN ('EMAIL','WALLET')),
  lookup hash32 NOT NULL,
  sealed_email text,
  address text CHECK (address ~ '^G[A-Z2-7]{55}$'),
  verified_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CHECK ((kind = 'EMAIL') = (sealed_email IS NOT NULL OR (removed_at IS NOT NULL AND address IS NULL))),
  CHECK ((kind = 'WALLET') = (address IS NOT NULL))
);
-- The database decides that one address belongs to one member, whatever runs at once.
CREATE UNIQUE INDEX login_methods_owner ON login_methods (kind, lookup) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX login_methods_one_email ON login_methods (user_id) WHERE kind = 'EMAIL' AND removed_at IS NULL;
CREATE INDEX login_methods_user ON login_methods (user_id);

CREATE TABLE login_method_events (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  method_id uuid,
  event text NOT NULL CHECK (event IN ('ADDED','REMOVED','SIGNED_OUT_EVERYWHERE')),
  kind text CHECK (kind IN ('EMAIL','WALLET')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX login_method_events_user ON login_method_events (user_id, id);
CREATE TRIGGER login_method_events_immutable BEFORE UPDATE OR DELETE ON login_method_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A fresh proof for one change to how a member signs in: for this session, this action and this target, used once.
CREATE TABLE step_ups (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  session_hash hash32 NOT NULL,
  action text NOT NULL CHECK (action IN ('LINK_EMAIL','CHANGE_EMAIL','LINK_WALLET','REMOVE_METHOD','FIRST_PASSKEY')),
  target hash32 NOT NULL,
  proof text NOT NULL CHECK (proof IN ('PASSKEY','WALLET','EMAIL')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX step_ups_session ON step_ups (session_hash, action) WHERE used_at IS NULL;

-- One code sent by email. `verifier` is a keyed hash of the code with everything it is good for. A resend replaces the
-- code in place, so the earlier one stops working.
CREATE TABLE email_challenges (
  id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('SIGN_IN','LINK','CHANGE','STEP_UP')),
  lookup hash32 NOT NULL,
  sealed_email text,
  user_id uuid REFERENCES users,
  -- The browser that asked: the hash of its flow cookie, or of its session.
  asked_by hash32 NOT NULL,
  step_action text,
  step_target hash32,
  generation int NOT NULL DEFAULT 1 CHECK (generation > 0),
  verifier hash32 NOT NULL,
  key_id text NOT NULL,
  failed_attempts int NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('OPEN','CONSUMED','SUPERSEDED','EXHAUSTED')),
  sent_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((purpose = 'SIGN_IN') = (user_id IS NULL)),
  CHECK ((purpose = 'STEP_UP') = (step_action IS NOT NULL AND step_target IS NOT NULL))
);
CREATE INDEX email_challenges_lookup ON email_challenges (lookup, created_at);
CREATE INDEX email_challenges_expiry ON email_challenges (expires_at);

-- Emails to send. `id` is the provider's idempotency key. The sealed content is erased as soon as nothing will send it.
CREATE TABLE email_outbox (
  id uuid PRIMARY KEY,
  challenge_id uuid REFERENCES email_challenges ON DELETE SET NULL,
  generation int,
  template text NOT NULL CHECK (template IN ('CODE','METHOD_ADDED','METHOD_REMOVED','EMAIL_CHANGED')),
  sealed text,
  state text NOT NULL CHECK (state IN ('PENDING','SENDING','UNKNOWN','ACCEPTED','FAILED','DROPPED')),
  attempts int NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  provider_id text,
  delivery text CHECK (delivery IN ('DELIVERED','DELAYED','BOUNCED','COMPLAINED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  CHECK (state IN ('PENDING','SENDING','UNKNOWN') OR sealed IS NULL)
);
CREATE INDEX email_outbox_due ON email_outbox (next_at) WHERE state IN ('PENDING','SENDING','UNKNOWN');
CREATE UNIQUE INDEX email_outbox_provider ON email_outbox (provider_id) WHERE provider_id IS NOT NULL;
CREATE TABLE email_webhook_events (id text PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now());

-- What is counted across every server process: sends, starts and wrong codes. `subject` is always a hash.
CREATE TABLE login_usage (
  id bigserial PRIMARY KEY,
  bucket text NOT NULL,
  subject hash32 NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX login_usage_window ON login_usage (bucket, subject, at);
CREATE INDEX login_usage_at ON login_usage (at);

-- What an outside wallet signs to sign its owner in, to be added as a way to sign in, or as a fresh proof.
CREATE TABLE wallet_login_challenges (
  id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('SIGN_IN','LINK','STEP_UP')),
  user_id uuid REFERENCES users,
  asked_by hash32 NOT NULL,
  step_action text,
  step_target hash32,
  origin text NOT NULL,
  network_id hash32 NOT NULL,
  epoch text NOT NULL,
  address text NOT NULL,
  method text NOT NULL CHECK (method IN ('SEP53_MESSAGE','SEP10_TRANSACTION')),
  payload text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((purpose = 'SIGN_IN') = (user_id IS NULL)),
  CHECK ((purpose = 'STEP_UP') = (step_action IS NOT NULL AND step_target IS NOT NULL))
);
CREATE INDEX wallet_login_challenges_expiry ON wallet_login_challenges (expires_at);
