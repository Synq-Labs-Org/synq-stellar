-- USDC from another chain straight into a one-coin group: an arrival of kind GROUP, whose receiver is a deposit
-- receiver bound to an intent the member registers in the group's vault. No row here moves money: the chain does.

SET LOCAL lock_timeout = '5s';

ALTER TABLE bridge_arrivals DROP CONSTRAINT bridge_arrivals_kind_check;
ALTER TABLE bridge_arrivals ADD CONSTRAINT bridge_arrivals_kind_check CHECK (kind IN ('PERSONAL','INVOICE','GROUP'));
-- The one-live-receiver rules are about invoices only.
ALTER TABLE bridge_arrivals DROP CONSTRAINT bridge_arrivals_check5;
ALTER TABLE bridge_arrivals ADD CONSTRAINT bridge_arrivals_check5 CHECK (kind <> 'INVOICE' OR burn_issued_at IS NULL OR receiver_at IS NOT NULL);
ALTER TABLE bridge_arrivals DROP CONSTRAINT bridge_arrivals_check6;
ALTER TABLE bridge_arrivals ADD CONSTRAINT bridge_arrivals_check6 CHECK (kind <> 'INVOICE' OR receiver_at IS NULL OR expires_at <= receiver_at + 21600);
ALTER TABLE bridge_claims DROP CONSTRAINT bridge_claims_kind_check;
ALTER TABLE bridge_claims ADD CONSTRAINT bridge_claims_kind_check CHECK (kind IN ('PERSONAL','INVOICE','GROUP'));

CREATE TABLE bridge_group_deposits (
  arrival_id hash32 PRIMARY KEY REFERENCES bridge_arrivals,
  group_id uuid NOT NULL REFERENCES groups,
  user_id uuid NOT NULL REFERENCES users,
  vault text NOT NULL CHECK (vault ~ '^C[A-Z2-7]{55}$'),
  member text NOT NULL CHECK (member ~ '^C[A-Z2-7]{55}$'),
  mandate_hash hash32 NOT NULL,
  min_shares atoms NOT NULL CHECK (min_shares > 0),
  nonce hash32 NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bridge_group_deposits_member ON bridge_group_deposits (user_id, group_id);
