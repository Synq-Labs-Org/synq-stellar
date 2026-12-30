-- USDC a member sends from their own account to an address on another chain: two passkey calls (approve, then burn),
-- then Circle's attestation and the mint over there. Only new objects.
CREATE TABLE departures (
  id hash32 PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  network_id hash32 NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_hash hash32 NOT NULL,
  account text NOT NULL,
  domain int NOT NULL CHECK (domain >= 0),
  recipient text NOT NULL CHECK (recipient ~ '^0x[0-9a-fA-F]{40}$'),
  -- Seven decimals, cut to the six the other chain has.
  amount_atoms atoms NOT NULL CHECK (amount_atoms > 0 AND amount_atoms % 10 = 0),
  max_fee_atoms atoms NOT NULL CHECK (max_fee_atoms < amount_atoms),
  -- APPROVE and BURN wait for the member. Nothing here ever goes back from BURNED or later.
  state text NOT NULL CHECK (state IN ('APPROVE','APPROVING','BURN','BURNING','BURNED','ATTESTED','ARRIVED')),
  -- The call prepared for the member's passkey and not yet sent.
  pending_operation uuid,
  pending_approval jsonb,
  -- The call that was sent and is being looked for, and the last ledger its signature can apply in.
  sent_operation uuid,
  expiry_ledger bigint,
  burn_tx hash32 UNIQUE,
  message text,
  attestation text,
  nonce hash32 UNIQUE,
  fee_atoms atoms,
  forward_tx text,
  forward_state text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK (state NOT IN ('BURNED','ATTESTED','ARRIVED') OR burn_tx IS NOT NULL),
  CHECK (state NOT IN ('ATTESTED','ARRIVED') OR (message IS NOT NULL AND attestation IS NOT NULL AND nonce IS NOT NULL)),
  CHECK (state NOT IN ('APPROVING','BURNING') OR (sent_operation IS NOT NULL AND expiry_ledger IS NOT NULL))
);
CREATE INDEX departures_owner ON departures (user_id, created_at DESC);
CREATE INDEX departures_moving ON departures (network_id, updated_at) WHERE state IN ('APPROVING','BURNING','BURNED','ATTESTED');
