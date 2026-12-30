-- A payment a member's own outside wallet makes and pays for: one classic transaction, built here, signed by the wallet,
-- sent once. Only new objects.
CREATE TABLE wallet_sends (
  id hash32 PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  network_id hash32 NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_hash hash32 NOT NULL,
  -- Who pays whom how much, so that a second one is not built while the first may still have landed.
  effect_hash hash32 NOT NULL,
  wallet_id uuid NOT NULL,
  source text NOT NULL,
  destination text NOT NULL,
  person_id uuid REFERENCES users,
  asset text NOT NULL CHECK (asset IN ('XLM','USDC')),
  atoms atoms NOT NULL CHECK (atoms > 0),
  operation text NOT NULL CHECK (operation IN ('PAYMENT','CREATE_ACCOUNT','TRANSFER')),
  unsigned_xdr text NOT NULL,
  tx_hash hash32 NOT NULL UNIQUE,
  sequence numeric(20,0) NOT NULL CHECK (sequence > 0),
  min_time bigint NOT NULL,
  max_time bigint NOT NULL CHECK (max_time > min_time),
  max_fee_stroops atoms NOT NULL,
  -- The wallet's signed bytes, sealed. Written before anything is sent.
  signed_xdr text,
  state text NOT NULL CHECK (state IN ('BUILT','SIGNED','SUBMITTED','CONFIRMED','FAILED','EXPIRED','CANCELLED','UNKNOWN')),
  reason text,
  ledger bigint,
  charged_stroops atoms,
  landed_at timestamptz,
  -- Set only once nothing about this transaction can change any more.
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK (state <> 'CONFIRMED' OR (ledger IS NOT NULL AND closed_at IS NOT NULL)),
  CHECK (state NOT IN ('SIGNED','SUBMITTED') OR signed_xdr IS NOT NULL)
);
CREATE INDEX wallet_sends_open ON wallet_sends (user_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX wallet_sends_in_flight ON wallet_sends (user_id, effect_hash) WHERE state IN ('SIGNED','SUBMITTED','UNKNOWN');

CREATE FUNCTION wallet_send_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'wallet sends are never deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'BUILT' OR NEW.signed_xdr IS NOT NULL THEN RAISE EXCEPTION 'a wallet send starts unsigned'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.user_id, NEW.network_id, NEW.idempotency_key, NEW.request_hash, NEW.effect_hash, NEW.wallet_id, NEW.source, NEW.destination,
      NEW.person_id, NEW.asset, NEW.atoms, NEW.operation, NEW.unsigned_xdr, NEW.tx_hash, NEW.sequence, NEW.min_time, NEW.max_time, NEW.max_fee_stroops)
     IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.network_id, OLD.idempotency_key, OLD.request_hash, OLD.effect_hash, OLD.wallet_id, OLD.source, OLD.destination,
      OLD.person_id, OLD.asset, OLD.atoms, OLD.operation, OLD.unsigned_xdr, OLD.tx_hash, OLD.sequence, OLD.min_time, OLD.max_time, OLD.max_fee_stroops)
     OR (OLD.signed_xdr IS NOT NULL AND NEW.signed_xdr IS DISTINCT FROM OLD.signed_xdr) THEN
    RAISE EXCEPTION 'immutable wallet send';
  END IF;
  IF OLD.closed_at IS NOT NULL THEN RAISE EXCEPTION 'a closed wallet send never changes'; END IF;
  IF NEW.state <> OLD.state AND NOT (CASE OLD.state
      WHEN 'BUILT' THEN NEW.state IN ('SIGNED','CANCELLED','EXPIRED','CONFIRMED','FAILED','UNKNOWN')
      WHEN 'SIGNED' THEN NEW.state IN ('SUBMITTED','FAILED','EXPIRED','CONFIRMED','UNKNOWN')
      WHEN 'SUBMITTED' THEN NEW.state IN ('CONFIRMED','FAILED','EXPIRED','UNKNOWN')
      WHEN 'UNKNOWN' THEN NEW.state IN ('CONFIRMED','FAILED','EXPIRED')
      WHEN 'CANCELLED' THEN NEW.state IN ('CONFIRMED','FAILED','EXPIRED','UNKNOWN')
      ELSE false END) THEN
    RAISE EXCEPTION 'illegal wallet send transition % to %', OLD.state, NEW.state;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wallet_sends_guard BEFORE INSERT OR UPDATE OR DELETE ON wallet_sends FOR EACH ROW EXECUTE FUNCTION wallet_send_guard();
