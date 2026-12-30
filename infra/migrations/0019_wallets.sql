-- Wallet bindings, proofs of control, the asset registry, a passkey audit and the activation budget. Only new objects:
-- no existing table gains, loses or rewrites a column or a row.

-- The new tables reference users, and the audit trigger goes on credentials. Rather than queue behind a long transaction,
-- with every later sign-in queueing behind this one, give up and let the migration be run again.
SET LOCAL lock_timeout = '5s';

-- An address a member has bound. SYNC_ACCOUNT is the member's smart account, VERIFIED only while its code and complete
-- rule set on chain match the member's passkeys: the row records the last check and is never authority by itself.
-- CLASSIC_G is an outside wallet and can only ever fund.
CREATE TABLE wallet_bindings (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  network_id hash32 NOT NULL,
  epoch text NOT NULL,
  address text NOT NULL CHECK (address ~ '^[GC][A-Z2-7]{55}$'),
  kind text NOT NULL CHECK (kind IN ('SYNC_ACCOUNT','CLASSIC_G')),
  proof_type text NOT NULL CHECK (proof_type IN ('ONCHAIN_RULES','SEP53_MESSAGE','SEP10_TRANSACTION')),
  proof_hash hash32 NOT NULL,
  status text NOT NULL CHECK (status IN ('VERIFIED','NOT_VERIFIED','REVOKED')),
  reason text,
  capabilities text[] NOT NULL,
  checked_ledger bigint,
  checked_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (user_id, network_id, epoch, address),
  CHECK ((kind = 'SYNC_ACCOUNT') = (address ~ '^C')),
  CHECK ((kind = 'SYNC_ACCOUNT') = (proof_type = 'ONCHAIN_RULES')),
  CHECK (kind = 'SYNC_ACCOUNT' OR capabilities <@ ARRAY['FUNDING_SOURCE']),
  CHECK (status = 'VERIFIED' OR capabilities = '{}'),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL))
);
-- One smart account per member and network epoch, and it is nobody else's. An outside address may be linked by several
-- members, each with their own proof: refusing the second would tell them that somebody else holds it.
CREATE UNIQUE INDEX wallet_bindings_account ON wallet_bindings (user_id, network_id, epoch) WHERE kind = 'SYNC_ACCOUNT';
CREATE UNIQUE INDEX wallet_bindings_account_owner ON wallet_bindings (network_id, epoch, address) WHERE kind = 'SYNC_ACCOUNT';

-- Every change of a binding's status, so that linking a wallet again leaves its earlier removal on record.
CREATE TABLE wallet_binding_events (
  id bigserial PRIMARY KEY,
  binding_id uuid NOT NULL REFERENCES wallet_bindings,
  user_id uuid NOT NULL REFERENCES users,
  address text NOT NULL,
  event text NOT NULL CHECK (event IN ('VERIFIED','NOT_VERIFIED','REVOKED')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX wallet_binding_events_address ON wallet_binding_events (user_id, address, event, occurred_at);
CREATE TRIGGER wallet_binding_events_immutable BEFORE UPDATE OR DELETE ON wallet_binding_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION record_wallet_binding_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO wallet_binding_events (binding_id, user_id, address, event) VALUES (NEW.id, NEW.user_id, NEW.address, NEW.status);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wallet_bindings_audit AFTER INSERT OR UPDATE OF status ON wallet_bindings FOR EACH ROW EXECUTE FUNCTION record_wallet_binding_event();

-- One attempt to prove control of an address: single use, short-lived and tied to the session that asked.
CREATE TABLE wallet_challenges (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  session_hash hash32 NOT NULL,
  origin text NOT NULL,
  network_id hash32 NOT NULL,
  epoch text NOT NULL,
  address text NOT NULL,
  purpose text NOT NULL CHECK (purpose = 'LINK_FUNDING_SOURCE'),
  method text NOT NULL CHECK (method IN ('SEP53_MESSAGE','SEP10_TRANSACTION')),
  payload text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  -- The database's clock orders a challenge against a removal.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX wallet_challenges_user ON wallet_challenges (user_id, created_at);
CREATE INDEX wallet_challenges_expiry ON wallet_challenges (expires_at);

-- The assets of each released registry version, as packages/registry holds them. Rows never change.
CREATE TABLE chain_asset_registry (
  registry_version int NOT NULL,
  asset_id text NOT NULL,
  network_id hash32 NOT NULL,
  epoch text NOT NULL,
  symbol text NOT NULL CHECK (symbol IN ('XLM','USDC')),
  kind text NOT NULL CHECK (kind IN ('NATIVE','STELLAR_ISSUED')),
  issuer text,
  contract text NOT NULL,
  decimals int NOT NULL CHECK (decimals = 7),
  PRIMARY KEY (registry_version, asset_id),
  CHECK ((kind = 'STELLAR_ISSUED') = (issuer IS NOT NULL))
);
INSERT INTO chain_asset_registry VALUES
  (1, 'stellar:cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472:1:XLM:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC:7',
    'cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472', '1', 'XLM', 'NATIVE', NULL, 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC', 7),
  (1, 'stellar:cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472:1:USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA:7',
    'cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472', '1', 'USDC', 'STELLAR_ISSUED', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', 7);
CREATE TRIGGER chain_asset_registry_immutable BEFORE UPDATE OR DELETE ON chain_asset_registry FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- When a passkey was enrolled, switched off, switched on or removed. Nothing about the device, browser or network it
-- came from is kept.
CREATE TABLE credential_events (
  id bigserial PRIMARY KEY,
  credential_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES users,
  event text NOT NULL CHECK (event IN ('ENROLLED','ACTIVATED','DEACTIVATED','REMOVED')),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credential_events_user ON credential_events (user_id, id);
CREATE TRIGGER credential_events_immutable BEFORE UPDATE OR DELETE ON credential_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE FUNCTION record_credential_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_event text;
BEGIN
  v_event := CASE
    WHEN TG_OP = 'INSERT' THEN 'ENROLLED'
    WHEN OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL THEN 'REMOVED'
    WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN 'DEACTIVATED'
    WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN 'ACTIVATED'
  END;
  IF v_event IS NOT NULL THEN
    INSERT INTO credential_events (credential_id, user_id, event) VALUES (NEW.credential_id, NEW.user_id, v_event);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER credentials_audit AFTER INSERT OR UPDATE OF revoked_at, removed_at ON credentials FOR EACH ROW EXECUTE FUNCTION record_credential_event();

-- A recorded permission to create a member's smart account at somebody's expense. Nothing is created without a row here
-- or a payer: signing up, chatting and inviting write none.
CREATE TABLE activation_grants (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  network_id hash32 NOT NULL,
  epoch text NOT NULL,
  source text NOT NULL CHECK (source IN ('TESTNET_BUDGET','GROUP_SPONSOR','INVITER')),
  granted_by uuid REFERENCES users,
  max_fee_stroops atoms NOT NULL CHECK (max_fee_stroops > 0),
  state text NOT NULL CHECK (state IN ('GRANTED','USED','REVOKED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'TESTNET_BUDGET') = (granted_by IS NULL))
);
CREATE UNIQUE INDEX activation_grants_open ON activation_grants (user_id, network_id, epoch) WHERE state = 'GRANTED';

-- What a sponsorship budget was given and what was taken from it. Entries are only ever added.
CREATE TABLE sponsor_budget_entries (
  id bigserial PRIMARY KEY,
  budget text NOT NULL,
  network_id hash32 NOT NULL,
  entry text NOT NULL CHECK (entry IN ('CREDIT','RESERVE','SPEND','RELEASE')),
  stroops atoms NOT NULL,
  reference text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (budget, reference, entry)
);
CREATE TRIGGER sponsor_budget_entries_immutable BEFORE UPDATE OR DELETE ON sponsor_budget_entries FOR EACH ROW EXECUTE FUNCTION forbid_change();
