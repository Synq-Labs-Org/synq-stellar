-- Payment requests between contacts, the attempts to pay them, receipts and chat cards. Only new objects: no existing
-- table gains, loses or rewrites a column or a row. One trigger goes on contacts. Needs nothing from 0019 to 0021.

SET LOCAL lock_timeout = '5s';

-- A request asks; it never authorises a debit. What was asked never changes: a change is a new request.
-- `ending` is why a request being paid is to be closed once no attempt can land any more.
CREATE TABLE payment_requests (
  id uuid PRIMARY KEY,
  requester uuid NOT NULL REFERENCES users,
  payer uuid NOT NULL REFERENCES users CHECK (payer <> requester),
  network_id hash32 NOT NULL,
  asset_id text NOT NULL,
  atoms atoms NOT NULL CHECK (atoms > 0),
  note text CHECK (length(note) BETWEEN 1 AND 140),
  reference hash32 NOT NULL UNIQUE,
  client_key text NOT NULL,
  ttl_seconds int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  state text NOT NULL CHECK (state IN ('open','paying','paid','declined','cancelled','expired','attention')),
  ending text CHECK (ending IN ('CONTACT_ENDED','REQUESTER_CANCELLED','PAYER_DECLINED')),
  attention text CHECK (attention IN ('UNEXPECTED_ATTEMPT','WRONG_RECIPIENT','WRONG_ASSET','WRONG_AMOUNT','DOUBLE','AFTER_END','LATE')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (requester, client_key),
  CHECK ((state = 'attention') = (attention IS NOT NULL))
);
CREATE INDEX payment_requests_payer ON payment_requests (payer, created_at);
CREATE INDEX payment_requests_requester ON payment_requests (requester, created_at);
CREATE INDEX payment_requests_live ON payment_requests (expires_at) WHERE state IN ('open','paying');

-- One attempt is one payment intent. A request is single use: it has at most one that is not released (the unique index
-- below), and one is released only when the ledger can no longer show a payment for it, or it was paid. The chain does
-- not stop two payers paying under one intent ID, so this is what does.
CREATE TABLE payment_request_attempts (
  request_id uuid NOT NULL REFERENCES payment_requests,
  attempt int NOT NULL CHECK (attempt > 0),
  intent_id hash32 UNIQUE,
  -- The recipient, asset and amount the intent was to have, and what the payer chose about fees.
  fixed jsonb NOT NULL,
  choices jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  PRIMARY KEY (request_id, attempt)
);
CREATE UNIQUE INDEX payment_request_attempts_live ON payment_request_attempts (request_id) WHERE released_at IS NULL;

-- One row per confirmed effect, written from ledger proof only. `landed_by` is the latest time the ledger allows it to
-- have happened.
CREATE TABLE transfer_receipts (
  id uuid PRIMARY KEY,
  network_id hash32 NOT NULL,
  intent_id hash32 NOT NULL,
  tx_hash hash32,
  ledger bigint NOT NULL CHECK (ledger > 0),
  landed_by timestamptz NOT NULL,
  payer uuid NOT NULL REFERENCES users,
  recipient uuid REFERENCES users,
  payer_address text NOT NULL,
  recipient_address text NOT NULL,
  asset_id text NOT NULL,
  atoms atoms NOT NULL CHECK (atoms > 0),
  fee_asset_id text,
  fee_atoms atoms,
  request_id uuid REFERENCES payment_requests,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, intent_id),
  UNIQUE (network_id, tx_hash),
  CHECK ((fee_asset_id IS NULL) = (fee_atoms IS NULL))
);
CREATE INDEX transfer_receipts_payer ON transfer_receipts (payer, confirmed_at);
CREATE INDEX transfer_receipts_recipient ON transfer_receipts (recipient, confirmed_at);
CREATE INDEX transfer_receipts_request ON transfer_receipts (request_id);
CREATE TRIGGER transfer_receipts_immutable BEFORE UPDATE OR DELETE ON transfer_receipts FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Cards in a direct chat, beside the messages and never among them, so that messages and old clients are untouched.
-- A card points at a record; what it shows is read from that record. `after_seq` is the last message before it.
CREATE TABLE direct_cards (
  chat_id uuid NOT NULL REFERENCES direct_chats,
  seq bigint NOT NULL,
  id uuid NOT NULL UNIQUE,
  after_seq bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('REQUEST','PAYMENT','PAYMENT_FAILED')),
  only_user uuid REFERENCES users,
  request_id uuid REFERENCES payment_requests,
  receipt_id uuid REFERENCES transfer_receipts,
  intent_id hash32,
  dedupe text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chat_id, seq),
  CHECK (CASE kind WHEN 'REQUEST' THEN request_id IS NOT NULL WHEN 'PAYMENT' THEN receipt_id IS NOT NULL ELSE intent_id IS NOT NULL END)
);
CREATE TRIGGER direct_cards_immutable BEFORE UPDATE OR DELETE ON direct_cards FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE FUNCTION payment_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payment requests are never deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' OR NEW.ending IS NOT NULL THEN RAISE EXCEPTION 'a payment request starts open'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.requester, NEW.payer, NEW.network_id, NEW.asset_id, NEW.atoms, NEW.note, NEW.reference, NEW.client_key,
      NEW.ttl_seconds, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.requester, OLD.payer, OLD.network_id, OLD.asset_id, OLD.atoms, OLD.note, OLD.reference,
      OLD.client_key, OLD.ttl_seconds, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'immutable payment request';
  END IF;
  IF NEW.state <> OLD.state AND NOT (CASE OLD.state
      WHEN 'open' THEN NEW.state IN ('paying','declined','cancelled','expired','attention')
      WHEN 'paying' THEN NEW.state IN ('open','paid','declined','cancelled','expired','attention')
      WHEN 'attention' THEN false
      ELSE NEW.state = 'attention' END) THEN
    RAISE EXCEPTION 'illegal payment request transition % to %', OLD.state, NEW.state;
  END IF;
  IF NEW.state = 'paid' AND OLD.state <> 'paid' AND NOT EXISTS (SELECT 1 FROM transfer_receipts
      WHERE request_id = NEW.id AND recipient = NEW.requester AND payer = NEW.payer AND asset_id = NEW.asset_id AND atoms = NEW.atoms) THEN
    RAISE EXCEPTION 'no matching receipt for a paid request';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_requests_guard BEFORE INSERT OR UPDATE OR DELETE ON payment_requests FOR EACH ROW EXECUTE FUNCTION payment_request_guard();

CREATE FUNCTION payment_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payment attempts are never deleted'; END IF;
  IF (NEW.request_id, NEW.attempt, NEW.fixed, NEW.choices, NEW.created_at)
     IS DISTINCT FROM (OLD.request_id, OLD.attempt, OLD.fixed, OLD.choices, OLD.created_at)
     OR (OLD.intent_id IS NOT NULL AND NEW.intent_id IS DISTINCT FROM OLD.intent_id)
     OR (OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at) THEN
    RAISE EXCEPTION 'immutable payment attempt';
  END IF;
  -- The request stays reserved while its payment is uncertain: the engine's intent is open until the ledger closes it.
  -- Looked up only where the engine's table exists (0020), so that the order of the migrations does not matter.
  IF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL AND NEW.intent_id IS NOT NULL AND to_regclass('payment_intents') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM payment_intents WHERE id = NEW.intent_id AND closed_at IS NULL) THEN
      RAISE EXCEPTION 'a payment that may still land keeps its request';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_request_attempts_guard BEFORE UPDATE OR DELETE ON payment_request_attempts FOR EACH ROW EXECUTE FUNCTION payment_attempt_guard();

-- A removal and a block both end a contact, in the transaction that does it: open requests between the two are
-- cancelled, and one being paid is marked to be, since money already approved cannot be called back.
CREATE FUNCTION end_payment_requests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE payment_requests SET
    state = CASE WHEN state = 'open' THEN 'cancelled' ELSE state END,
    ending = coalesce(ending, 'CONTACT_ENDED'), updated_at = now()
  WHERE state IN ('open','paying') AND ((requester = OLD.a AND payer = OLD.b) OR (requester = OLD.b AND payer = OLD.a));
  RETURN OLD;
END $$;
CREATE TRIGGER contacts_end_payment_requests AFTER DELETE ON contacts FOR EACH ROW EXECUTE FUNCTION end_payment_requests();

-- In-app notices of what happened to a request, for its two members. One per member, request and kind, however often it is
-- reported. A notice says which request and what happened, never how much or to what address. Written here so that no
-- change of state can miss one. A removal and a block both end in CONTACT_ENDED and write the same rows.
CREATE TABLE payment_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  request_id uuid NOT NULL REFERENCES payment_requests,
  kind text NOT NULL CHECK (kind IN ('RECEIVED','DECLINED','CANCELLED','EXPIRED','PAID','ATTENTION')),
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  UNIQUE (user_id, request_id, kind)
);
CREATE INDEX payment_notices_user ON payment_notices (user_id, created_at);

CREATE FUNCTION payment_request_notices() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  what text;
  who uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    what := 'RECEIVED'; who := ARRAY[NEW.payer];
  ELSIF NEW.state = OLD.state THEN
    RETURN NEW;
  ELSIF NEW.state = 'declined' THEN
    what := 'DECLINED'; who := ARRAY[NEW.requester];
  ELSIF NEW.state = 'cancelled' THEN
    what := 'CANCELLED';
    who := CASE WHEN NEW.ending = 'REQUESTER_CANCELLED' THEN ARRAY[NEW.payer] ELSE ARRAY[NEW.requester, NEW.payer] END;
  ELSIF NEW.state IN ('expired','paid','attention') THEN
    -- 'paid' can only be reached with a matching receipt (payment_request_guard).
    what := upper(NEW.state); who := ARRAY[NEW.requester, NEW.payer];
  ELSE
    RETURN NEW;
  END IF;
  INSERT INTO payment_notices (user_id, request_id, kind) SELECT u, NEW.id, what FROM unnest(who) AS u
    ON CONFLICT (user_id, request_id, kind) DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_requests_notices AFTER INSERT OR UPDATE ON payment_requests FOR EACH ROW EXECUTE FUNCTION payment_request_notices();
