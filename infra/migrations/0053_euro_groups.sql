-- Euro (EURC) groups, and EURC sent from a member's own wallet or passkey account. A euro group is the contract's one-coin mode with the
-- EURC contract in the slot it calls usdc (docs/ASSET_VAULT.md). No existing row changes: every one still passes.
SET LOCAL lock_timeout = '5s';

ALTER TABLE asset_groups
  DROP CONSTRAINT asset_groups_mode_check,
  DROP CONSTRAINT asset_groups_base_asset_check,
  DROP CONSTRAINT asset_groups_check,
  ADD CONSTRAINT asset_groups_mode_check CHECK (mode IN ('USDC_ONLY','XLM_ONLY','MIXED','EURC_ONLY')),
  ADD CONSTRAINT asset_groups_base_asset_check CHECK (base_asset IN ('USDC','XLM','EURC')),
  ADD CONSTRAINT asset_groups_check CHECK (base_asset = CASE mode WHEN 'XLM_ONLY' THEN 'XLM' WHEN 'EURC_ONLY' THEN 'EURC' ELSE 'USDC' END),
  -- The reviewed test-network EURC contract is a euro group's coin and no other group's: never beside XLM in a
  -- two-coin vault, whose price would read it as a dollar.
  ADD CONSTRAINT asset_groups_euro CHECK (
    (mode = 'EURC_ONLY') = (usdc = 'CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ')
    AND xlm <> 'CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ');

ALTER TABLE groups
  DROP CONSTRAINT groups_intended_holds_check,
  ADD CONSTRAINT groups_intended_holds_check CHECK (intended_holds IN ('USDC_ONLY','XLM_ONLY','MIXED','EURC_ONLY'));

ALTER TABLE wallet_sends
  DROP CONSTRAINT wallet_sends_asset_check,
  ADD CONSTRAINT wallet_sends_asset_check CHECK (asset IN ('XLM','USDC','EURC'));

-- A transfer out of a member's own passkey account of a coin the payment router does not move: what was asked, and the
-- approval its passkey signs. What became of it is its execution's, under 'sponsor:<user>:<id>'.
CREATE TABLE account_sends (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  network_id hash32 NOT NULL,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_hash hash32 NOT NULL,
  -- Who pays whom how much, so that a second one is not sent while the first may still land.
  effect_hash hash32 NOT NULL,
  source text NOT NULL,
  destination text NOT NULL CHECK (destination <> source),
  person_id uuid REFERENCES users,
  asset text NOT NULL CHECK (asset = 'EURC'),
  atoms atoms NOT NULL CHECK (atoms > 0),
  approval jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX account_sends_effect ON account_sends (user_id, effect_hash);
