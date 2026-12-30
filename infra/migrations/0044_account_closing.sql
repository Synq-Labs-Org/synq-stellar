-- Closing an account. Asked with a fresh proof, waited for seven days, then done once by the closing worker. The users
-- row stays as an empty stub, because payments, votes and other people's records point at it.
CREATE TABLE account_closures (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users,
  state          text NOT NULL CHECK (state IN ('WAITING', 'CANCELLED', 'REFUSED', 'CLOSED')),
  asked_at       timestamptz NOT NULL DEFAULT now(),
  close_at       timestamptz NOT NULL,
  -- When the day-before notice was queued. Nothing closes until it is a day old.
  reminded_at    timestamptz,
  next_at        timestamptz NOT NULL,
  ended_at       timestamptz,
  erase_messages boolean NOT NULL,
  -- Money too small or impossible to send, named and accepted when asking: [{asset, address, atoms}].
  leftovers      jsonb NOT NULL DEFAULT '[]',
  CHECK ((state = 'WAITING') = (ended_at IS NULL))
);
CREATE UNIQUE INDEX account_closures_waiting ON account_closures (user_id) WHERE state = 'WAITING';
CREATE INDEX account_closures_due ON account_closures (next_at) WHERE state = 'WAITING';
CREATE INDEX account_closures_user ON account_closures (user_id, asked_at);

ALTER TABLE users ADD COLUMN closed_at timestamptz;

-- A closed account's username is nobody's, and is never given out again.
CREATE TABLE retired_usernames (username text PRIMARY KEY, retired_at timestamptz NOT NULL DEFAULT now());

CREATE FUNCTION users_username_not_retired() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM retired_usernames WHERE username = NEW.username) THEN
    RAISE EXCEPTION 'that username is not given out again' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END $$;

-- Nothing new may point at a closed account. The share lock waits for a closing that is under way and then sees it. Only
-- rows that start something are asked: a record of what the ledger already did is never refused.
CREATE FUNCTION refuse_closed_account() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  name text;
  who uuid;
  gone timestamptz;
BEGIN
  FOREACH name IN ARRAY TG_ARGV LOOP
    who := (to_jsonb(NEW) ->> name)::uuid;
    IF who IS NOT NULL THEN
      SELECT closed_at INTO gone FROM users WHERE id = who FOR KEY SHARE;
      IF gone IS NOT NULL THEN
        RAISE EXCEPTION 'this account is closed' USING ERRCODE = 'SL002';
      END IF;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- The chain may still say a closed account's passkey holds a rule. Here it stays off.
CREATE FUNCTION closed_passkey_stays_off() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.revoked_at IS NULL AND EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND closed_at IS NOT NULL) THEN
    NEW.revoked_at := OLD.revoked_at;
  END IF;
  RETURN NEW;
END $$;

-- Some databases hold only part of the schema, so each table is asked for.
DO $guard$
DECLARE
  wanted text[];
BEGIN
  IF to_regclass('users') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'username') THEN
    CREATE TRIGGER users_username_not_retired BEFORE INSERT OR UPDATE OF username ON users
      FOR EACH ROW WHEN (NEW.username IS NOT NULL) EXECUTE FUNCTION users_username_not_retired();
  END IF;

  -- table, what is guarded, then the columns that name an account
  FOREACH wanted SLICE 1 IN ARRAY ARRAY[
    ['memberships', 'INSERT OR UPDATE OF status', 'user_id', ''],
    ['group_invitations', 'INSERT', 'inviter', 'invitee'],
    ['contact_requests', 'INSERT', 'sender', 'recipient'],
    ['contacts', 'INSERT', 'a', 'b'],
    ['invite_links', 'INSERT', 'owner', ''],
    ['direct_messages', 'INSERT', 'sender', ''],
    ['sessions', 'INSERT', 'user_id', ''],
    ['credentials', 'INSERT', 'user_id', ''],
    ['login_methods', 'INSERT', 'user_id', ''],
    ['operations', 'INSERT', 'user_id', ''],
    ['payment_intents', 'INSERT', 'user_id', ''],
    ['payment_requests', 'INSERT', 'requester', 'payer'],
    ['wallet_sends', 'INSERT', 'user_id', 'person_id'],
    ['deposit_intents', 'INSERT', 'user_id', ''],
    ['activation_grants', 'INSERT', 'user_id', ''],
    ['business_roles', 'INSERT', 'user_id', ''],
    ['preferences', 'INSERT', 'user_id', ''],
    ['ai_wishes', 'INSERT', 'owner_user_id', ''],
    ['ai_consents', 'INSERT', 'user_id', '']
  ] LOOP
    IF to_regclass(wanted[1]) IS NOT NULL THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE %s ON %I FOR EACH ROW EXECUTE FUNCTION refuse_closed_account(%s)',
        'open_account_' || wanted[1], wanted[2], wanted[1],
        CASE WHEN wanted[4] = '' THEN quote_literal(wanted[3]) ELSE quote_literal(wanted[3]) || ', ' || quote_literal(wanted[4]) END);
    END IF;
  END LOOP;

  IF to_regclass('credentials') IS NOT NULL THEN
    CREATE TRIGGER credentials_closed_account BEFORE UPDATE ON credentials
      FOR EACH ROW EXECUTE FUNCTION closed_passkey_stays_off();
  END IF;

  IF to_regclass('step_ups') IS NOT NULL THEN
    ALTER TABLE step_ups DROP CONSTRAINT step_ups_action_check;
    ALTER TABLE step_ups ADD CONSTRAINT step_ups_action_check CHECK (action IN
      ('LINK_EMAIL', 'CHANGE_EMAIL', 'LINK_WALLET', 'REMOVE_METHOD', 'FIRST_PASSKEY', 'BUSINESS_ROLES', 'BUSINESS_RECEIVING', 'CLOSE_ACCOUNT'));
  END IF;

  IF to_regclass('email_outbox') IS NOT NULL THEN
    ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_template_check;
    ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_template_check CHECK (template IN
      ('CODE', 'METHOD_ADDED', 'METHOD_REMOVED', 'EMAIL_CHANGED', 'PASSKEY_FIRST', 'PASSKEY_ADDED', 'PASSKEY_THIRD', 'PASSKEY_REMOVED',
       'CLOSE_ASKED', 'CLOSE_TOMORROW', 'CLOSE_CANCELLED', 'CLOSE_REFUSED', 'CLOSE_DONE'));
  END IF;
END $guard$;

-- A closing may also write "Closed account" over the name in the lines that say who left or was removed, and nothing else.
CREATE OR REPLACE FUNCTION chat_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.kind = 'MESSAGE' AND OLD.actor <> 'system' AND NOT (OLD.payload ? 'erased')
       AND NEW.payload = '{"text":"Message removed","erased":true}'::jsonb
       AND to_jsonb(NEW) - 'payload' = to_jsonb(OLD) - 'payload'
       AND current_setting('sync.eraser', true) = OLD.actor THEN
      RETURN NEW;
    END IF;
    IF OLD.actor = 'system' AND OLD.payload ? 'notice' AND NEW.payload - 'text' = OLD.payload - 'text'
       AND to_jsonb(NEW) - 'payload' = to_jsonb(OLD) - 'payload'
       AND current_setting('sync.closer', true) IN (OLD.payload ->> 'userId', OLD.payload ->> 'byUserId') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'immutable row in %', TG_TABLE_NAME;
END $$;
