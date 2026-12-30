-- What keeps a retry from taking effect beside an earlier approval. Two new tables that refer to no other, and no existing
-- object changes.
SET LOCAL lock_timeout = '5s';

-- The nonce and expiry of the last authorization entry prepared for one operation (a hash), so that a retry made while
-- that entry could still take effect uses the same ones. `action_keys` name the executions its approvals would have.
CREATE TABLE approval_nonces (
  network hash32 NOT NULL,
  slot hash32 NOT NULL,
  nonce bigint NOT NULL,
  first_ledger bigint NOT NULL CHECK (first_ledger > 0),
  expires_ledger bigint NOT NULL CHECK (expires_ledger > 0),
  signed boolean NOT NULL DEFAULT false,
  action_keys text[] NOT NULL,
  -- When the nonce and expiry were first given out, by the server's clock.
  issued_at timestamptz NOT NULL,
  PRIMARY KEY (network, slot)
);
CREATE INDEX approval_nonces_expiry ON approval_nonces (network, expires_ledger);

-- An approval that took effect without the member having had that answer, with the transaction and the events it caused
-- where they could be found, or one that could not be checked (went_through false). Until acknowledged, nothing new of that
-- operation is prepared.
CREATE TABLE landed_approvals (
  network hash32 NOT NULL,
  id hash32 NOT NULL,
  slot hash32 NOT NULL,
  user_id uuid NOT NULL,
  fn text NOT NULL,
  tx_hash hash32,
  ledger bigint,
  events jsonb NOT NULL,
  went_through boolean NOT NULL,
  found_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  PRIMARY KEY (network, id)
);
CREATE INDEX landed_approvals_open ON landed_approvals (network, slot) WHERE acknowledged_at IS NULL;
