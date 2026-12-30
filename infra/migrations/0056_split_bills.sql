-- Splitting a bill, the pay link for somebody without an account, and private pay requests. Only new objects: no existing
-- table gains, loses or rewrites a column or a row. One trigger goes on contacts.

SET LOCAL lock_timeout = '5s';

-- One thing a person paid, and who is asked for their part of it. A private bill stores no amount, coin or title: each of
-- its parts is sealed between the two it concerns.
CREATE TABLE bill_splits (
  id uuid PRIMARY KEY,
  creator uuid NOT NULL REFERENCES users,
  group_id uuid REFERENCES groups,
  chat_id uuid REFERENCES direct_chats,
  -- The last message before it, so that a chat can show it in its place.
  after_seq bigint NOT NULL,
  network_id hash32 NOT NULL,
  private boolean NOT NULL,
  asset_id text,
  total atoms CHECK (total > 0),
  own_atoms atoms,
  title text CHECK (length(title) BETWEEN 1 AND 140),
  client_key text NOT NULL,
  -- What was asked, so that a repeat of the key with something else is refused.
  fingerprint hash32 NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (creator, client_key),
  CHECK ((group_id IS NULL) <> (chat_id IS NULL)),
  CHECK (CASE WHEN private THEN asset_id IS NULL AND total IS NULL AND own_atoms IS NULL AND title IS NULL
         ELSE asset_id IS NOT NULL AND total IS NOT NULL AND own_atoms IS NOT NULL AND own_atoms <= total END)
);
CREATE INDEX bill_splits_group ON bill_splits (group_id, created_at) WHERE group_id IS NOT NULL;
CREATE INDEX bill_splits_chat ON bill_splits (chat_id, created_at) WHERE chat_id IS NOT NULL;

-- One person's part. A member asked inside Sync (`debtor`) or somebody outside it, known only by the name typed (`label`).
-- A member's part of a public bill is a payment request, and its payment is that request's. Anything else keeps its state here.
CREATE TABLE bill_parts (
  id uuid PRIMARY KEY,
  split_id uuid NOT NULL REFERENCES bill_splits,
  position int NOT NULL,
  debtor uuid REFERENCES users,
  label text CHECK (length(label) BETWEEN 1 AND 40),
  atoms atoms CHECK (atoms > 0),
  request_id uuid UNIQUE REFERENCES payment_requests,
  -- A private request: coin, amount and words, sealed between the two.
  sealed text CHECK (length(sealed) <= 2000),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','paying','sent','paid','declined','cancelled','paid_outside','attention')),
  -- A private request ends by itself; a payer who is paying holds it until `claim_until`.
  expires_at timestamptz,
  claim uuid,
  claim_until timestamptz,
  reminded_at timestamptz,
  reminders int NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (split_id, position),
  UNIQUE (split_id, debtor),
  CHECK ((debtor IS NULL) <> (label IS NULL)),
  CHECK (sealed IS NULL OR (debtor IS NOT NULL AND atoms IS NULL AND request_id IS NULL AND expires_at IS NOT NULL)),
  CHECK (sealed IS NOT NULL OR atoms IS NOT NULL),
  CHECK (request_id IS NULL OR debtor IS NOT NULL)
);
CREATE INDEX bill_parts_debtor ON bill_parts (debtor) WHERE debtor IS NOT NULL;
CREATE INDEX bill_parts_private_live ON bill_parts (expires_at) WHERE sealed IS NOT NULL AND state IN ('open','paying','sent');

CREATE FUNCTION bill_part_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'bill parts are never deleted'; END IF;
  IF (NEW.id, NEW.split_id, NEW.position, NEW.debtor, NEW.label, NEW.atoms, NEW.request_id, NEW.sealed, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.split_id, OLD.position, OLD.debtor, OLD.label, OLD.atoms, OLD.request_id, OLD.sealed, OLD.expires_at) THEN
    RAISE EXCEPTION 'immutable bill part';
  END IF;
  IF NEW.state <> OLD.state AND (OLD.state = 'attention' OR (OLD.state IN ('paid','paid_outside') AND NEW.state <> 'attention')) THEN
    RAISE EXCEPTION 'illegal bill part transition % to %', OLD.state, NEW.state;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bill_parts_guard BEFORE UPDATE OR DELETE ON bill_parts FOR EACH ROW EXECUTE FUNCTION bill_part_guard();

-- A link for one outside part. `terms` is everything its page shows, fixed when it is made: the person sharing it carries
-- its digest in the link, so that it cannot be changed afterwards. The token is kept only as its hash.
CREATE TABLE bill_links (
  id uuid PRIMARY KEY,
  part_id uuid NOT NULL REFERENCES bill_parts,
  token_hash hash32 NOT NULL UNIQUE,
  terms text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE UNIQUE INDEX bill_links_live ON bill_links (part_id) WHERE revoked_at IS NULL;

-- A guest's own transaction, prepared here and signed by their wallet. At most one at a time per part, and it stays
-- while it could still land.
CREATE TABLE bill_attempts (
  part_id uuid NOT NULL REFERENCES bill_parts,
  attempt int NOT NULL CHECK (attempt > 0),
  link_id uuid NOT NULL REFERENCES bill_links,
  from_address text NOT NULL,
  key_hash hash32 NOT NULL,
  tx_hash hash32 NOT NULL UNIQUE,
  xdr text NOT NULL,
  valid_until timestamptz NOT NULL,
  caller_hash hash32 NOT NULL,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  released_at timestamptz,
  outcome text CHECK (outcome IN ('PAID','FAILED','EXPIRED')),
  PRIMARY KEY (part_id, attempt)
);
CREATE UNIQUE INDEX bill_attempts_live ON bill_attempts (part_id) WHERE released_at IS NULL;

-- Every confirmed transfer of a guest's transaction, from the ledger alone. One pays a part only when it is exactly what
-- was asked; anything else is kept with the reason.
CREATE TABLE bill_payments (
  id uuid PRIMARY KEY,
  part_id uuid NOT NULL REFERENCES bill_parts,
  network_id hash32 NOT NULL,
  tx_hash hash32 NOT NULL,
  op_index int NOT NULL,
  ledger bigint NOT NULL,
  paid_at timestamptz NOT NULL,
  from_address text NOT NULL,
  to_address text NOT NULL,
  asset_id text NOT NULL,
  atoms atoms NOT NULL,
  settles boolean NOT NULL,
  exception text CHECK (exception IN ('WRONG_RECIPIENT','WRONG_ASSET','WRONG_AMOUNT','DUPLICATE','AFTER_END')),
  UNIQUE (network_id, tx_hash, op_index),
  CHECK (settles = (exception IS NULL))
);
CREATE UNIQUE INDEX bill_payments_settles ON bill_payments (part_id) WHERE settles;
CREATE TRIGGER bill_payments_immutable BEFORE UPDATE OR DELETE ON bill_payments FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A removal and a block end what one of the two privately asked the other that nobody has started to pay. Public parts
-- end with their payment requests (migration 0022).
CREATE FUNCTION end_private_asks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bill_parts p SET state = 'cancelled', updated_at = now() FROM bill_splits s
   WHERE s.id = p.split_id AND p.sealed IS NOT NULL AND p.state = 'open'
     AND ((s.creator = OLD.a AND p.debtor = OLD.b) OR (s.creator = OLD.b AND p.debtor = OLD.a));
  RETURN OLD;
END $$;
CREATE TRIGGER contacts_end_private_asks AFTER DELETE ON contacts FOR EACH ROW EXECUTE FUNCTION end_private_asks();

-- Nothing new may point at a closed account (migration 0044).
DO $guard$
BEGIN
  IF to_regproc('refuse_closed_account') IS NOT NULL THEN
    CREATE TRIGGER open_account_bill_splits BEFORE INSERT ON bill_splits FOR EACH ROW EXECUTE FUNCTION refuse_closed_account('creator');
    CREATE TRIGGER open_account_bill_parts BEFORE INSERT ON bill_parts FOR EACH ROW EXECUTE FUNCTION refuse_closed_account('debtor');
  END IF;
END $guard$;
