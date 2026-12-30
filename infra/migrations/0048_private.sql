-- Private payments, test network only. Two sorts of table that must never be joined: those that name a member hold only
-- public or account facts (a receiving key, a payment into the pool that is waiting for its signature), and those about
-- private transactions name nobody. No count per person is kept here at all.

-- What a contact pays to: public, and signed by the member's own account so that the payer can check it.
CREATE TABLE private_receiving_keys (
  user_id  uuid PRIMARY KEY REFERENCES users,
  account  text NOT NULL,
  owner    hash32 NOT NULL,
  view_key hash32 NOT NULL,
  proof    jsonb NOT NULL
);

-- Keys that were replaced, as digests. Nobody is shown them; an old signature cannot put an old key back.
CREATE TABLE private_retired_keys (
  user_id uuid NOT NULL REFERENCES users,
  digest  hash32 NOT NULL,
  PRIMARY KEY (user_id, digest)
);

-- A payment from the member's own account into the pool, until its signature arrives. The ledger shows that account
-- paying in anyway.
CREATE TABLE private_pay_ins (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users,
  approval   jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

-- What the relayer sent. No member, and no time once it is settled. MEMBER rows are calls of a private member of a group,
-- whom Sync knows: private_operations keeps their hash too.
CREATE TABLE private_sends (
  id         uuid PRIMARY KEY,
  relayer    text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('TRANSACT', 'OPEN_EXIT', 'SWAP', 'ADDRESS', 'MEMBER', 'MEMBER_EXIT')),
  -- A digest of what was asked, without proof or signature, so that a repeat finds its answer.
  effect     hash32 NOT NULL,
  nullifiers text[] NOT NULL DEFAULT '{}',
  tx_hash    hash32 NOT NULL,
  state      text NOT NULL CHECK (state IN ('PENDING', 'CONFIRMED', 'SPENT', 'FAILED', 'EXPIRED', 'UNKNOWN')),
  signed_xdr text,
  min_time   bigint,
  max_time   bigint,
  CHECK (CASE WHEN state = 'PENDING' THEN signed_xdr IS NOT NULL AND min_time IS NOT NULL AND max_time IS NOT NULL
              ELSE signed_xdr IS NULL AND min_time IS NULL AND max_time IS NULL END)
);
-- One in flight for each fee account: its sequence numbers are one lane.
CREATE UNIQUE INDEX private_sends_lane ON private_sends (relayer) WHERE state = 'PENDING';
CREATE UNIQUE INDEX private_sends_effect ON private_sends (effect) WHERE state IN ('PENDING', 'CONFIRMED');
CREATE INDEX private_sends_nullifiers ON private_sends USING gin (nullifiers);

-- What the relayer has spent in one day, all members together.
CREATE TABLE private_budget (
  day     date PRIMARY KEY,
  sends   int NOT NULL DEFAULT 0,
  stroops bigint NOT NULL DEFAULT 0
);
