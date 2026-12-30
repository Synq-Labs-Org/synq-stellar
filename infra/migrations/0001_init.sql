-- Confirmed read model and durable intent records. Contracts are authoritative; no row here can mint shares or move funds.
CREATE DOMAIN atoms AS numeric(39,0) CHECK (VALUE >= 0);
CREATE DOMAIN hash32 AS text CHECK (VALUE ~ '^[0-9a-f]{64}$');

CREATE TABLE users (id uuid PRIMARY KEY, display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 60),
  smart_account text UNIQUE, network_id hash32 NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE credentials (credential_id text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, public_key bytea NOT NULL,
  authenticator_kind text NOT NULL CHECK (authenticator_kind IN ('PLATFORM','EMULATOR')), role text NOT NULL CHECK (role IN ('OWNER','RECOVERY')),
  revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE challenges (id uuid PRIMARY KEY, challenge bytea NOT NULL UNIQUE, purpose text NOT NULL, user_id uuid REFERENCES users,
  origin text NOT NULL, rp_id text NOT NULL, bound_hash hash32, expires_at timestamptz NOT NULL, consumed_at timestamptz);
CREATE TABLE sessions (token_hash hash32 PRIMARY KEY, user_id uuid NOT NULL REFERENCES users, expires_at timestamptz NOT NULL, revoked_at timestamptz);

CREATE TABLE groups (id uuid PRIMARY KEY, chain_group_id hash32 NOT NULL UNIQUE, name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_by uuid NOT NULL REFERENCES users, vault text UNIQUE, mandate text UNIQUE, authority text UNIQUE,
  next_seq bigint NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE memberships (group_id uuid REFERENCES groups, user_id uuid REFERENCES users, role text NOT NULL CHECK (role IN ('CREATOR','MEMBER')),
  status text NOT NULL CHECK (status IN ('ACTIVE','LEFT')), joined_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, user_id));
CREATE TABLE invites (id uuid PRIMARY KEY, group_id uuid NOT NULL REFERENCES groups, token_hash hash32 NOT NULL UNIQUE, created_by uuid NOT NULL REFERENCES users,
  expires_at timestamptz NOT NULL, used_by uuid REFERENCES users, used_at timestamptz, revoked_at timestamptz);
CREATE TABLE chat_events (id uuid PRIMARY KEY, group_id uuid NOT NULL REFERENCES groups, seq bigint NOT NULL, kind text NOT NULL, actor text NOT NULL,
  correlation_id text, visibility text NOT NULL DEFAULT 'GROUP', payload jsonb NOT NULL, client_key text, occurred_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, seq), UNIQUE (group_id, actor, client_key));

CREATE TABLE preferences (group_id uuid REFERENCES groups, user_id uuid REFERENCES users, revision int NOT NULL, body jsonb NOT NULL,
  source_event_ids uuid[] NOT NULL, confirmed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, user_id, revision));
CREATE TABLE mandates (group_id uuid REFERENCES groups, version int NOT NULL, hash hash32 NOT NULL, state text NOT NULL CHECK (state IN
  ('DRAFT','PROPOSED','AWAITING_APPROVAL','APPROVED','ACTIVE','REJECTED','EXPIRED','SUPERSEDED','PAUSED')), params jsonb NOT NULL, terms jsonb NOT NULL,
  voters_hash hash32 NOT NULL, tx_hash hash32, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, version), UNIQUE (group_id, hash));
CREATE TABLE votes (group_id uuid, version int, user_id uuid REFERENCES users, hash hash32 NOT NULL, tx_hash hash32 NOT NULL, confirmed_ledger bigint NOT NULL,
  PRIMARY KEY (group_id, version, user_id), FOREIGN KEY (group_id, version) REFERENCES mandates);

CREATE TABLE snapshots (id hash32 PRIMARY KEY, schema_version int NOT NULL, ledger_from bigint NOT NULL, ledger_to bigint NOT NULL,
  quality text NOT NULL, body jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), CHECK (ledger_to >= ledger_from));
CREATE TABLE deposit_intents (id hash32 PRIMARY KEY, group_id uuid NOT NULL REFERENCES groups, user_id uuid NOT NULL REFERENCES users, route text NOT NULL
  CHECK (route IN ('NATIVE','REFERENCED','CCTP')), receiver text UNIQUE, expected_atoms atoms NOT NULL, min_shares atoms NOT NULL, mandate_hash hash32 NOT NULL,
  mux_id numeric(20,0) UNIQUE, state text NOT NULL, flags text[] NOT NULL DEFAULT '{}', body jsonb NOT NULL, expires_at timestamptz NOT NULL,
  credit_tx hash32 UNIQUE, credited_atoms atoms, credited_shares atoms, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE bridge_messages (source_domain int NOT NULL, nonce hash32 NOT NULL, intent_id hash32 REFERENCES deposit_intents, source_tx hash32 NOT NULL,
  message_hash hash32 NOT NULL UNIQUE, amount_atoms atoms NOT NULL, fee_atoms atoms, attestation_status text NOT NULL, destination_tx hash32 UNIQUE,
  PRIMARY KEY (source_domain, nonce));
CREATE TABLE quarantine (id uuid PRIMARY KEY, reason text NOT NULL, trace jsonb NOT NULL, network_ref text NOT NULL UNIQUE, resolved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE plans (id hash32 PRIMARY KEY, group_id uuid NOT NULL REFERENCES groups, snapshot_id hash32 NOT NULL REFERENCES snapshots, mandate_hash hash32 NOT NULL,
  decision text NOT NULL CHECK (decision IN ('ALLOW','DENY','HOLD')), reasons text[] NOT NULL, body jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE executions (id uuid PRIMARY KEY, action_key text NOT NULL UNIQUE, group_id uuid REFERENCES groups, plan_id hash32 REFERENCES plans, kind text NOT NULL,
  state text NOT NULL CHECK (state IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED','SIGNED_PERSISTED','SUBMITTED','CONFIRMED','RECONCILED','REJECTED','FAILED','UNKNOWN')),
  ticket_hash hash32, tx_hash hash32 UNIQUE, signed_xdr text, valid_until timestamptz, attempts int NOT NULL DEFAULT 0, expected jsonb NOT NULL,
  effect jsonb, denial_code text, version int NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE sponsor_usage (id bigserial PRIMARY KEY, scope_kind text NOT NULL, scope_id text NOT NULL, day date NOT NULL, fee_stroops atoms NOT NULL, operations int NOT NULL,
  UNIQUE (scope_kind, scope_id, day));

CREATE TABLE chain_events (network_id hash32 NOT NULL, event_id text NOT NULL, contract text NOT NULL, ledger bigint NOT NULL, tx_hash hash32 NOT NULL,
  kind text NOT NULL, body jsonb NOT NULL, PRIMARY KEY (network_id, event_id));
CREATE INDEX chain_events_contract ON chain_events (contract, ledger);
CREATE TABLE cursors (name text PRIMARY KEY, cursor text NOT NULL, ledger bigint NOT NULL, gap_detected boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now());

CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'immutable row in %', TG_TABLE_NAME; END $$;
CREATE TRIGGER snapshots_immutable BEFORE UPDATE OR DELETE ON snapshots FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER chat_events_immutable BEFORE UPDATE OR DELETE ON chat_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER chain_events_immutable BEFORE UPDATE OR DELETE ON chain_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
