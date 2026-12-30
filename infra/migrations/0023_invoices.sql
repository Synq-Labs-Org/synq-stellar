-- Businesses, their roles, invoices, checkout links, the attempts to pay them and every confirmed payment made towards
-- them. Only new objects: no existing table gains, loses or rewrites a column or a row. Needs nothing from 0019 to 0022.
-- Nothing here holds or moves money: an invoice gives nobody any power over a payer's funds.

SET LOCAL lock_timeout = '5s';

CREATE TABLE businesses (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_by uuid NOT NULL REFERENCES users,
  client_key text NOT NULL,
  -- The verified address of the wallet controller who set it, and whose it is. Cleared when they lose that role.
  receiving_kind text CHECK (receiving_kind IN ('CLASSIC_G','CONTRACT_C')),
  receiving_address text CHECK (receiving_address ~ '^[GC][A-Z2-7]{55}$'),
  receiving_binding int,
  receiving_by uuid REFERENCES users,
  invoice_seq int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (created_by, client_key),
  CHECK ((receiving_address IS NULL) = (receiving_kind IS NULL) AND (receiving_address IS NULL) = (receiving_binding IS NULL)
    AND (receiving_address IS NULL) = (receiving_by IS NULL))
);

CREATE TABLE business_roles (
  business_id uuid NOT NULL REFERENCES businesses,
  user_id uuid NOT NULL REFERENCES users,
  role text NOT NULL CHECK (role IN ('OWNER','BILLING','VIEWER','WALLET')),
  PRIMARY KEY (business_id, user_id, role)
);
CREATE INDEX business_roles_user ON business_roles (user_id);

CREATE TABLE business_audit (
  id bigserial PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses,
  actor uuid NOT NULL REFERENCES users,
  action text NOT NULL,
  subject text,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX business_audit_business ON business_audit (business_id, id);
CREATE TRIGGER business_audit_immutable BEFORE UPDATE OR DELETE ON business_audit FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- What was drafted never changes (a change is a new revision), and once issued neither does what was signed.
CREATE TABLE invoices (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses,
  number int NOT NULL,
  revision int NOT NULL CHECK (revision > 0),
  replaces uuid UNIQUE REFERENCES invoices,
  client_key text NOT NULL,
  network_id hash32 NOT NULL,
  asset_id text NOT NULL,
  atoms atoms NOT NULL CHECK (atoms > 0),
  -- Sealed by the application (as signed transaction bytes are), each bound to its business, invoice and field.
  -- Amounts, status and digests stay readable, for reconciliation.
  title text NOT NULL CHECK (title LIKE 'enc1:%'),
  details text CHECK (details LIKE 'enc1:%'),
  ttl_seconds int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL CHECK (state IN ('DRAFT','ISSUED','PAID','VOID')),
  -- The canonical encoding waiting for the issuer's signature, then the one they signed.
  pending text,
  descriptor text,
  descriptor_hash hash32 UNIQUE,
  reference hash32 UNIQUE,
  issued_by uuid REFERENCES users,
  proof jsonb,
  recipient_address text,
  issued_at timestamptz,
  expires_at timestamptz,
  UNIQUE (business_id, client_key),
  UNIQUE (business_id, number, revision),
  CHECK ((descriptor IS NULL) = (descriptor_hash IS NULL) AND (descriptor IS NULL) = (reference IS NULL)
    AND (descriptor IS NULL) = (issued_by IS NULL) AND (descriptor IS NULL) = (proof IS NULL)
    AND (descriptor IS NULL) = (recipient_address IS NULL) AND (descriptor IS NULL) = (issued_at IS NULL)
    AND (descriptor IS NULL) = (expires_at IS NULL)),
  CHECK (state IN ('DRAFT','VOID') OR descriptor IS NOT NULL)
);
CREATE INDEX invoices_business ON invoices (business_id, created_at);

CREATE TABLE invoice_links (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES invoices,
  -- Only the hash of the token is kept: a copy of the database opens no checkout.
  token_hash hash32 NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX invoice_links_invoice ON invoice_links (invoice_id);

-- A member's attempt is one payment intent; a guest's is one unsigned transaction, known by its hash. An invoice has at
-- most one that is not released (the unique index), and one is released only when it can no longer land, or has.
CREATE TABLE invoice_attempts (
  invoice_id uuid NOT NULL REFERENCES invoices,
  attempt int NOT NULL CHECK (attempt > 0),
  kind text NOT NULL CHECK (kind IN ('MEMBER','GUEST')),
  payer uuid REFERENCES users,
  intent_id hash32 UNIQUE,
  fixed jsonb,
  choices jsonb,
  from_address text,
  key_hash hash32,
  -- The checkout link it was started from and, hashed with it, who by: what the limit on holds is counted over.
  link_id uuid NOT NULL REFERENCES invoice_links,
  caller_hash hash32 NOT NULL,
  tx_hash hash32 UNIQUE,
  xdr text,
  valid_until timestamptz,
  -- When the service was handed the signed transaction, written before it is sent.
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  -- REPRICED: the fee rose before it could be sent, and the same payer tries again. It is no lapsed hold.
  outcome text CHECK (outcome IN ('PAID','FAILED','EXPIRED','REPRICED')),
  repriced_at timestamptz,
  PRIMARY KEY (invoice_id, attempt),
  CHECK ((kind = 'MEMBER') = (payer IS NOT NULL AND fixed IS NOT NULL AND choices IS NOT NULL)),
  CHECK ((kind = 'GUEST') = (from_address IS NOT NULL AND key_hash IS NOT NULL AND tx_hash IS NOT NULL AND xdr IS NOT NULL AND valid_until IS NOT NULL)),
  CHECK (kind = 'MEMBER' OR intent_id IS NULL),
  CHECK (kind = 'GUEST' OR sent_at IS NULL),
  CHECK ((released_at IS NULL) = (outcome IS NULL))
);
CREATE UNIQUE INDEX invoice_attempts_live ON invoice_attempts (invoice_id) WHERE released_at IS NULL;

-- One row per confirmed transfer towards an invoice, from the ledger only. `settles`: it is the payment that paid it.
-- Every other one says why it did not (`exception`), for the business to deal with.
CREATE TABLE invoice_payments (
  id uuid PRIMARY KEY,
  invoice_id uuid NOT NULL REFERENCES invoices,
  network_id hash32 NOT NULL,
  tx_hash hash32,
  op_index int NOT NULL CHECK (op_index >= 0),
  intent_id hash32,
  ledger bigint NOT NULL CHECK (ledger > 0),
  paid_at timestamptz NOT NULL,
  payer uuid REFERENCES users,
  from_address text NOT NULL,
  to_address text NOT NULL,
  asset_id text NOT NULL,
  atoms atoms NOT NULL CHECK (atoms > 0),
  settles boolean NOT NULL,
  exception text CHECK (exception IN ('UNDER','OVER','WRONG_ASSET','WRONG_RECIPIENT','LATE','DUPLICATE','AFTER_VOID','UNBOUND')),
  resolution text CHECK (resolution IN ('ACCEPTED','REFUNDED','KEPT')),
  resolved_by uuid REFERENCES users,
  resolved_at timestamptz,
  note text CHECK (note LIKE 'enc1:%'),
  refund_tx_hash hash32,
  refund_atoms atoms,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, tx_hash, op_index),
  UNIQUE (network_id, intent_id),
  UNIQUE (network_id, refund_tx_hash),
  CHECK (tx_hash IS NOT NULL OR intent_id IS NOT NULL),
  CHECK (CASE WHEN exception IS NULL THEN settles AND resolution IS NULL ELSE settles = (resolution IS NOT DISTINCT FROM 'ACCEPTED') END),
  CHECK ((resolution IS NULL) = (resolved_by IS NULL) AND (resolution IS NULL) = (resolved_at IS NULL)),
  CHECK ((resolution IS NOT DISTINCT FROM 'REFUNDED') = (refund_tx_hash IS NOT NULL) AND (refund_tx_hash IS NULL) = (refund_atoms IS NULL))
);
CREATE UNIQUE INDEX invoice_payments_one_settles ON invoice_payments (invoice_id) WHERE settles;
CREATE INDEX invoice_payments_invoice ON invoice_payments (invoice_id, paid_at);

-- Where the watch on a receiving address has got to. `gap_*`: ledgers the node no longer had, first and last seen.
CREATE TABLE invoice_observer (
  network_id hash32 NOT NULL,
  address text NOT NULL,
  start_ledger bigint NOT NULL CHECK (start_ledger > 0),
  cursor text,
  gap_from bigint,
  gap_to bigint,
  PRIMARY KEY (network_id, address)
);

-- Who read or exported invoices, and when. No contents. `link_id` is a payer's checkout link.
CREATE TABLE invoice_access_log (
  id bigserial PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses,
  invoice_id uuid REFERENCES invoices,
  actor uuid REFERENCES users,
  link_id uuid REFERENCES invoice_links,
  action text NOT NULL CHECK (action IN ('READ','LIST','EXPORT','CHECKOUT')),
  at timestamptz NOT NULL DEFAULT now(),
  CHECK ((actor IS NULL) <> (link_id IS NULL))
);
CREATE INDEX invoice_access_log_business ON invoice_access_log (business_id, id);
CREATE TRIGGER invoice_access_log_immutable BEFORE UPDATE OR DELETE ON invoice_access_log FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'invoices are never deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'DRAFT' OR NEW.descriptor IS NOT NULL THEN RAISE EXCEPTION 'an invoice starts as a draft'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.business_id, NEW.number, NEW.revision, NEW.replaces, NEW.client_key, NEW.network_id, NEW.asset_id, NEW.atoms,
      NEW.title, NEW.details, NEW.ttl_seconds, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.business_id, OLD.number, OLD.revision, OLD.replaces, OLD.client_key, OLD.network_id, OLD.asset_id,
      OLD.atoms, OLD.title, OLD.details, OLD.ttl_seconds, OLD.created_at)
     OR (OLD.state <> 'DRAFT' AND (NEW.descriptor, NEW.descriptor_hash, NEW.reference, NEW.issued_by, NEW.proof, NEW.recipient_address,
         NEW.issued_at, NEW.expires_at)
       IS DISTINCT FROM (OLD.descriptor, OLD.descriptor_hash, OLD.reference, OLD.issued_by, OLD.proof, OLD.recipient_address,
         OLD.issued_at, OLD.expires_at)) THEN
    RAISE EXCEPTION 'immutable invoice';
  END IF;
  IF NEW.state <> OLD.state AND NOT (CASE OLD.state
      WHEN 'DRAFT' THEN NEW.state IN ('ISSUED','VOID')
      WHEN 'ISSUED' THEN NEW.state IN ('PAID','VOID')
      ELSE false END) THEN
    RAISE EXCEPTION 'illegal invoice transition % to %', OLD.state, NEW.state;
  END IF;
  IF NEW.state = 'PAID' AND OLD.state <> 'PAID' AND NOT EXISTS (SELECT 1 FROM invoice_payments WHERE invoice_id = NEW.id AND settles) THEN
    RAISE EXCEPTION 'no verified payment for a paid invoice';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoices_guard BEFORE INSERT OR UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_guard();

CREATE FUNCTION invoice_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'invoice payments are never deleted'; END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Only the business's one decision is ever added.
    IF (NEW.id, NEW.invoice_id, NEW.network_id, NEW.tx_hash, NEW.op_index, NEW.intent_id, NEW.ledger, NEW.paid_at, NEW.payer,
        NEW.from_address, NEW.to_address, NEW.asset_id, NEW.atoms, NEW.exception, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.invoice_id, OLD.network_id, OLD.tx_hash, OLD.op_index, OLD.intent_id, OLD.ledger, OLD.paid_at,
        OLD.payer, OLD.from_address, OLD.to_address, OLD.asset_id, OLD.atoms, OLD.exception, OLD.created_at)
       OR OLD.resolution IS NOT NULL OR OLD.exception IS NULL THEN
      RAISE EXCEPTION 'immutable invoice payment';
    END IF;
  END IF;
  -- Whatever the code believes, only exactly the invoice's asset and amount, to exactly its address, can pay it.
  IF NEW.settles AND NOT EXISTS (SELECT 1 FROM invoices WHERE id = NEW.invoice_id AND state = 'ISSUED' AND network_id = NEW.network_id
      AND recipient_address = NEW.to_address AND asset_id = NEW.asset_id AND atoms = NEW.atoms) THEN
    RAISE EXCEPTION 'this payment cannot pay the invoice';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoice_payments_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION invoice_payment_guard();

CREATE FUNCTION invoice_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'invoice attempts are never deleted'; END IF;
  IF (NEW.invoice_id, NEW.attempt, NEW.kind, NEW.payer, NEW.fixed, NEW.choices, NEW.from_address, NEW.key_hash, NEW.tx_hash, NEW.xdr,
      NEW.valid_until, NEW.created_at, NEW.link_id, NEW.caller_hash)
     IS DISTINCT FROM (OLD.invoice_id, OLD.attempt, OLD.kind, OLD.payer, OLD.fixed, OLD.choices, OLD.from_address, OLD.key_hash,
      OLD.tx_hash, OLD.xdr, OLD.valid_until, OLD.created_at, OLD.link_id, OLD.caller_hash)
     OR (OLD.intent_id IS NOT NULL AND NEW.intent_id IS DISTINCT FROM OLD.intent_id)
     OR (OLD.sent_at IS NOT NULL AND NEW.sent_at IS DISTINCT FROM OLD.sent_at)
     OR (OLD.repriced_at IS NOT NULL AND NEW.repriced_at IS DISTINCT FROM OLD.repriced_at)
     OR (OLD.released_at IS NOT NULL AND (NEW.released_at, NEW.outcome) IS DISTINCT FROM (OLD.released_at, OLD.outcome)) THEN
    RAISE EXCEPTION 'immutable invoice attempt';
  END IF;
  -- As for payment requests (0022): the engine's intent is open while its payment is uncertain.
  IF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL AND NEW.intent_id IS NOT NULL AND to_regclass('payment_intents') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM payment_intents WHERE id = NEW.intent_id AND closed_at IS NULL) THEN
      RAISE EXCEPTION 'a payment that may still land keeps its invoice';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoice_attempts_guard BEFORE UPDATE OR DELETE ON invoice_attempts FOR EACH ROW EXECUTE FUNCTION invoice_attempt_guard();
