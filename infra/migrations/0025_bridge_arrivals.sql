-- USDC arriving from another chain for a person or an invoice: what was agreed before the burn, every burn followed, and
-- the claim, credit and recovery of each message. Only new objects. Nothing here holds or moves money: the chain does,
-- and no row here lets anyone be paid twice.

SET LOCAL lock_timeout = '5s';

-- The terms fixed before a burn. `id` is the hash of them, so an altered row is noticed when it is read.
CREATE TABLE bridge_arrivals (
  id hash32 PRIMARY KEY,
  -- A member, or for an invoice a guest, known only by the hash of the key their browser holds.
  user_id uuid REFERENCES users,
  guest_key hash32,
  network_id hash32 NOT NULL,
  request_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PERSONAL','INVOICE')),
  source_domain bigint NOT NULL CHECK (source_domain BETWEEN 0 AND 4294967295),
  claim_id hash32 NOT NULL,
  -- The invoice service's own name for what is being paid; null for a person.
  claim_ref text CHECK (length(claim_ref) <= 200),
  amount_atoms atoms NOT NULL CHECK (amount_atoms > 0),
  max_fee_atoms atoms NOT NULL,
  fee_cap_atoms atoms NOT NULL,
  min_received_atoms atoms NOT NULL CHECK (min_received_atoms > 0),
  recovery text NOT NULL CHECK (recovery ~ '^[GC][A-Z2-7]{55}$'),
  destination_type text NOT NULL CHECK (destination_type IN ('ACCOUNT','RECEIVER')),
  destination_address text NOT NULL CHECK (destination_address ~ '^[GC][A-Z2-7]{55}$' OR destination_address ~ '^M[A-Z2-7]{68}$'),
  payee text NOT NULL CHECK (payee ~ '^[GC][A-Z2-7]{55}$' OR payee ~ '^M[A-Z2-7]{68}$'),
  -- The receiver's deadline, Unix seconds; null when an account is paid directly.
  expires_at bigint CHECK (expires_at > 0),
  -- Set once, when the burn data is given out.
  burn_issued_at bigint,
  -- For an invoice: set once, before its receiver is created. It holds the invoice's one live receiver.
  receiver_at bigint CHECK (receiver_at > 0),
  -- When the worker looks next; null when there is nothing it could do.
  next_check_at timestamptz,
  finalize_attempts int NOT NULL DEFAULT 0 CHECK (finalize_attempts >= 0),
  recover_attempts int NOT NULL DEFAULT 0 CHECK (recover_attempts >= 0),
  -- The last thing that stopped progress, a code. PAID_WITHOUT_CLAIM: the chain paid and no credit was allowed.
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_key),
  UNIQUE (guest_key, request_key),
  CHECK ((user_id IS NULL) <> (guest_key IS NULL)),
  CHECK (guest_key IS NULL OR kind = 'INVOICE'),
  CHECK ((destination_type = 'RECEIVER') = (expires_at IS NOT NULL)),
  CHECK (kind = 'PERSONAL' OR destination_type = 'RECEIVER'),
  CHECK (destination_type = 'RECEIVER' OR destination_address = payee),
  -- No burn data for an invoice without its receiver held, and such a receiver pays for six hours at most.
  CHECK (kind = 'PERSONAL' OR burn_issued_at IS NULL OR receiver_at IS NOT NULL),
  CHECK (kind = 'PERSONAL' OR receiver_at IS NULL OR expires_at <= receiver_at + 21600)
);
CREATE INDEX bridge_arrivals_due ON bridge_arrivals (next_check_at) WHERE next_check_at IS NOT NULL;
CREATE INDEX bridge_arrivals_owner ON bridge_arrivals (user_id, created_at);
CREATE INDEX bridge_arrivals_claim ON bridge_arrivals (claim_id);

-- One row per burn transaction a payer named for an arrival. A second burn has its own row: it is followed, minted and
-- recovered, never credited. Naming somebody else's transaction only gets this row REJECTED.
CREATE TABLE bridge_sources (
  arrival_id hash32 NOT NULL REFERENCES bridge_arrivals,
  source_tx hash32 NOT NULL,
  state text NOT NULL DEFAULT 'SUBMITTED' CHECK (state IN ('SUBMITTED','SENT','CLAIMED','MINTED','REJECTED')),
  source_message text,
  message text,
  attestation text,
  nonce hash32,
  -- The Stellar ledger when the message was claimed: no mint of it can be older.
  claim_ledger bigint,
  destination_tx hash32,
  mint_attempts int NOT NULL DEFAULT 0 CHECK (mint_attempts >= 0),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (arrival_id, source_tx),
  CHECK (state IN ('SUBMITTED','REJECTED') OR source_message IS NOT NULL),
  CHECK (state NOT IN ('CLAIMED','MINTED') OR (message IS NOT NULL AND attestation IS NOT NULL AND nonce IS NOT NULL AND claim_ledger IS NOT NULL))
);
CREATE INDEX bridge_sources_nonce ON bridge_sources (nonce);

CREATE TABLE bridge_claims (
  arrival_id hash32 NOT NULL REFERENCES bridge_arrivals,
  source_domain bigint NOT NULL CHECK (source_domain BETWEEN 0 AND 4294967295),
  destination_domain int NOT NULL DEFAULT 27 CHECK (destination_domain = 27),
  nonce hash32 NOT NULL,
  message_hash hash32 NOT NULL UNIQUE,
  source_tx hash32 NOT NULL,
  claim_id hash32 NOT NULL,
  kind text NOT NULL CHECK (kind IN ('PERSONAL','INVOICE')),
  recipient text NOT NULL,
  amount_atoms atoms NOT NULL CHECK (amount_atoms > 0),
  recovery text NOT NULL,
  state text NOT NULL CHECK (state IN ('CLAIMED','RECOVERY_REQUIRED','CREDITED')),
  reason text,
  claimed_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_domain, destination_domain, nonce)
);
CREATE UNIQUE INDEX bridge_claims_one_credit_per_claim ON bridge_claims (claim_id) WHERE state = 'CREDITED';
-- Of all the messages for one claim id only one may ever wait for its credit.
CREATE UNIQUE INDEX bridge_claims_one_open_per_claim ON bridge_claims (claim_id) WHERE state IN ('CLAIMED','CREDITED');
CREATE INDEX bridge_claims_arrival ON bridge_claims (arrival_id);

CREATE TABLE bridge_credits (
  claim_id hash32 PRIMARY KEY,
  source_domain bigint NOT NULL,
  destination_domain int NOT NULL DEFAULT 27,
  nonce hash32 NOT NULL,
  message_hash hash32 NOT NULL UNIQUE REFERENCES bridge_claims (message_hash),
  recipient text NOT NULL,
  atoms atoms NOT NULL CHECK (atoms > 0),
  tx_hash hash32 NOT NULL UNIQUE,
  submitted_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_domain, destination_domain, nonce) REFERENCES bridge_claims (source_domain, destination_domain, nonce)
);
CREATE TRIGGER bridge_credits_immutable BEFORE UPDATE OR DELETE ON bridge_credits FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Money the receiver gave back to the recovery address, from its own events.
CREATE TABLE bridge_recoveries (
  arrival_id hash32 NOT NULL REFERENCES bridge_arrivals,
  tx_hash hash32 NOT NULL,
  atoms atoms NOT NULL CHECK (atoms > 0),
  recovery text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (arrival_id, tx_hash)
);
CREATE TRIGGER bridge_recoveries_immutable BEFORE UPDATE OR DELETE ON bridge_recoveries FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- At most one live receiver for an invoice: the contract cannot know the invoice was closed or paid, so each one is a way
-- for late money to still reach the merchant. Live is held, not yet expired, and nothing given back from it. The lock
-- makes two at once take turns, so the second sees the first.
CREATE FUNCTION bridge_one_live_receiver() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.receiver_at IS NOT NULL THEN
    IF (NEW.receiver_at, NEW.expires_at, NEW.claim_id, NEW.kind) IS DISTINCT FROM (OLD.receiver_at, OLD.expires_at, OLD.claim_id, OLD.kind) THEN
      RAISE EXCEPTION 'a held receiver is not changed';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind <> 'INVOICE' OR NEW.receiver_at IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.claim_id::text, 2500));
  IF EXISTS (SELECT 1 FROM bridge_arrivals a WHERE a.claim_id = NEW.claim_id AND a.id <> NEW.id AND a.kind = 'INVOICE'
      AND a.receiver_at IS NOT NULL AND a.expires_at > NEW.receiver_at
      AND NOT EXISTS (SELECT 1 FROM bridge_recoveries r WHERE r.arrival_id = a.id)) THEN
    RAISE EXCEPTION 'this invoice already has a live receiver' USING ERRCODE = 'unique_violation', CONSTRAINT = 'bridge_one_live_receiver';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bridge_one_live_receiver BEFORE INSERT OR UPDATE ON bridge_arrivals FOR EACH ROW EXECUTE FUNCTION bridge_one_live_receiver();
