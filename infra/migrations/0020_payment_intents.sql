-- Payment intents, the approvals asked for them, what the sponsor holds for each and their receipts. Only new objects.
-- Sending is the existing `executions` table, one row per intent under the action key 'payment:<intent id>'.

CREATE TABLE payment_intents (
  id hash32 PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  network_id hash32 NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  terms jsonb NOT NULL,
  terms_hash hash32 NOT NULL,
  -- Who pays whom how much: the same for a retry of one payment whatever its fee or quote.
  effect_hash hash32 NOT NULL,
  state text NOT NULL CHECK (state IN
    ('DRAFT','QUOTED','AWAITING_SIGNATURE','SIGNED','SUBMITTED','CONFIRMED','FAILED','EXPIRED','CANCELLED','UNKNOWN')),
  version int NOT NULL DEFAULT 0,
  -- The canonical encoding, exactly the bytes that are hashed. Written once, when quoted.
  intent text,
  intent_hash hash32 UNIQUE,
  quote jsonb,
  expires_at timestamptz,
  reason text,
  tx_hash hash32,
  -- Set only on proof from the ledger that nothing about this intent can change any more.
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK ((intent IS NULL) = (intent_hash IS NULL) AND (intent IS NULL) = (quote IS NULL) AND (intent IS NULL) = (expires_at IS NULL)),
  CHECK (state IN ('DRAFT','CANCELLED','EXPIRED') OR intent IS NOT NULL)
);
CREATE INDEX payment_intents_owner ON payment_intents (user_id, created_at);
CREATE INDEX payment_intents_open ON payment_intents (state) WHERE state NOT IN ('CONFIRMED','FAILED','EXPIRED','CANCELLED');
-- A signature is never asked for a payment while an earlier one for it is unsettled.
CREATE UNIQUE INDEX payment_intents_in_flight ON payment_intents (user_id, effect_hash)
  WHERE state IN ('AWAITING_SIGNATURE','SIGNED','SUBMITTED','UNKNOWN');

-- Every change of state, in order.
CREATE TABLE payment_intent_transitions (
  id bigserial PRIMARY KEY,
  intent_id hash32 NOT NULL REFERENCES payment_intents,
  from_state text,
  to_state text NOT NULL,
  version int NOT NULL,
  reason text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (intent_id, version)
);
CREATE TRIGGER payment_intent_transitions_immutable BEFORE UPDATE OR DELETE ON payment_intent_transitions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- What the member was asked to sign, and their signed entries (sealed like signed transaction bytes). `request_hash` is
-- what the router's receipt holds for exactly this call, so that the receipt can be matched without rebuilding it.
CREATE TABLE payment_authorisations (
  intent_id hash32 PRIMARY KEY REFERENCES payment_intents,
  unsigned_entries text[] NOT NULL,
  request_hash hash32 NOT NULL,
  signed_entries text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- What is held of the sponsor's XLM for one intent. Only the payments budget, so nothing here can draw on exits.
CREATE TABLE payment_reservations (
  intent_id hash32 PRIMARY KEY REFERENCES payment_intents,
  budget text NOT NULL CHECK (budget = 'payments'),
  stroops atoms NOT NULL CHECK (stroops > 0),
  quota jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('HELD','SETTLED')),
  actual_stroops atoms,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CHECK ((state = 'SETTLED') = (actual_stroops IS NOT NULL) AND (state = 'SETTLED') = (settled_at IS NOT NULL))
);

-- Proof that a payment happened: a successful transaction whose effects matched the intent, or, resolved by an operator
-- where the history is gone, the router's own receipt. With the network fee the sponsor paid and the fee it received.
CREATE TABLE payment_receipts (
  intent_id hash32 PRIMARY KEY REFERENCES payment_intents,
  proof text NOT NULL CHECK (proof IN ('TRANSACTION','ROUTER_RECEIPT')),
  tx_hash hash32 UNIQUE CHECK (tx_hash IS NOT NULL OR proof = 'ROUTER_RECEIPT'),
  ledger bigint NOT NULL,
  network_fee_stroops atoms NOT NULL,
  fee_asset_id text NOT NULL,
  fee_atoms atoms NOT NULL,
  transfers jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER payment_receipts_immutable BEFORE UPDATE OR DELETE ON payment_receipts FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Every outcome an operator decided for an unknown payment, with the evidence they gave and what the ledger showed.
CREATE TABLE payment_resolutions (
  id bigserial PRIMARY KEY,
  intent_id hash32 NOT NULL REFERENCES payment_intents,
  operator text NOT NULL CHECK (length(operator) BETWEEN 1 AND 80),
  outcome text NOT NULL CHECK (outcome IN ('CONFIRMED','FAILED')),
  evidence text NOT NULL CHECK (length(evidence) BETWEEN 1 AND 2000),
  observed jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER payment_resolutions_immutable BEFORE UPDATE OR DELETE ON payment_resolutions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Passkey approvals that produced a signed entry, by their challenge: that entry is never prepared again.
CREATE TABLE completed_entry_approvals (
  digest bytea PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  completed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER completed_entry_approvals_immutable BEFORE UPDATE OR DELETE ON completed_entry_approvals FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- The state machine holds in the database too: what was asked and what was sealed never change, a state moves only along
-- these edges, one version at a time, and nothing is CONFIRMED without its receipt.
CREATE FUNCTION payment_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payment intents are never deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' OR NEW.version <> 0 THEN RAISE EXCEPTION 'a payment intent starts as a draft'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.user_id, NEW.network_id, NEW.idempotency_key, NEW.terms, NEW.terms_hash, NEW.effect_hash)
     IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.network_id, OLD.idempotency_key, OLD.terms, OLD.terms_hash, OLD.effect_hash)
     OR (OLD.intent IS NOT NULL AND (NEW.intent, NEW.intent_hash, NEW.quote, NEW.expires_at)
         IS DISTINCT FROM (OLD.intent, OLD.intent_hash, OLD.quote, OLD.expires_at)) THEN
    RAISE EXCEPTION 'immutable payment intent';
  END IF;
  -- Closing an ended intent changes nothing else and happens once. A closed one never changes again.
  IF OLD.closed_at IS NOT NULL THEN RAISE EXCEPTION 'illegal payment intent transition from a closed intent'; END IF;
  IF NEW.closed_at IS NOT NULL AND NEW.state = OLD.state AND NEW.version = OLD.version
     AND OLD.state IN ('FAILED','EXPIRED','CANCELLED') THEN
    RETURN NEW;
  END IF;
  IF NEW.version <> OLD.version + 1 OR NOT (CASE OLD.state
      WHEN 'DRAFT' THEN NEW.state IN ('QUOTED','EXPIRED','CANCELLED')
      WHEN 'QUOTED' THEN NEW.state IN ('AWAITING_SIGNATURE','EXPIRED','CANCELLED')
      WHEN 'AWAITING_SIGNATURE' THEN NEW.state IN ('SIGNED','EXPIRED','CANCELLED','CONFIRMED','UNKNOWN')
      WHEN 'SIGNED' THEN NEW.state IN ('SUBMITTED','FAILED','EXPIRED','CONFIRMED','UNKNOWN')
      WHEN 'SUBMITTED' THEN NEW.state IN ('CONFIRMED','FAILED','EXPIRED','UNKNOWN')
      WHEN 'UNKNOWN' THEN NEW.state IN ('CONFIRMED','FAILED','EXPIRED')
      WHEN 'FAILED' THEN NEW.state IN ('CONFIRMED','UNKNOWN')
      WHEN 'EXPIRED' THEN NEW.state IN ('CONFIRMED','UNKNOWN')
      WHEN 'CANCELLED' THEN NEW.state IN ('CONFIRMED','UNKNOWN')
      ELSE false END) THEN
    RAISE EXCEPTION 'illegal payment intent transition % to %', OLD.state, NEW.state;
  END IF;
  IF NEW.state = 'CONFIRMED' AND NOT EXISTS (SELECT 1 FROM payment_receipts WHERE intent_id = NEW.id) THEN
    RAISE EXCEPTION 'no receipt for a confirmed payment';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_intents_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_intents FOR EACH ROW EXECUTE FUNCTION payment_intent_guard();

CREATE FUNCTION record_payment_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO payment_intent_transitions (intent_id, from_state, to_state, version, reason)
  VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.state END, NEW.state, NEW.version, NEW.reason);
  RETURN NEW;
END $$;
CREATE TRIGGER payment_intents_history AFTER INSERT ON payment_intents FOR EACH ROW EXECUTE FUNCTION record_payment_transition();
CREATE TRIGGER payment_intents_changes AFTER UPDATE ON payment_intents FOR EACH ROW WHEN (OLD.version IS DISTINCT FROM NEW.version)
  EXECUTE FUNCTION record_payment_transition();

-- A passkey approval that was asked for and not yet given: what `completed_entry_approvals` records once it is.
CREATE TABLE payment_entry_approvals (
  intent_id hash32 NOT NULL REFERENCES payment_intents,
  signer text NOT NULL,
  approval jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (intent_id, signer)
);

-- The address shown to a member who has no account yet, and the passkey it was derived from. Written once: money may be
-- sent to a shown address, so the account created later must be the one at it.
CREATE TABLE payment_new_accounts (
  user_id uuid PRIMARY KEY REFERENCES users,
  factory text NOT NULL,
  credential_id text NOT NULL REFERENCES credentials,
  key_data text NOT NULL,
  address text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER payment_new_accounts_immutable BEFORE UPDATE OR DELETE ON payment_new_accounts FOR EACH ROW EXECUTE FUNCTION forbid_change();
