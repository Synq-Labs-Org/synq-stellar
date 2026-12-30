-- Which working passkey approved adding this one. Null for the first passkey and for any stored before that proof was
-- required, which are never offered for adding.
ALTER TABLE credentials ADD COLUMN approved_by text;
-- When the account was seen to have dropped this passkey's rule.
ALTER TABLE credentials ADD COLUMN removed_at timestamptz;
-- An account change the network no longer reports on, settled from the account's rules after its time window passed.
ALTER TABLE operations ADD COLUMN chain_outcome text CHECK (chain_outcome IN ('APPLIED','NOT_APPLIED'));
