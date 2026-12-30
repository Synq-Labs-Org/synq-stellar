-- Read model of redemption requests as the vault shows them, and the member-signed unwind entries the keeper may submit.
-- The vault is authoritative: nothing here locks shares, holds cash or moves funds.
CREATE TABLE redemption_requests (
  vault text NOT NULL,
  request_id bigint NOT NULL CHECK (request_id > 0),
  group_id uuid NOT NULL REFERENCES groups,
  member text,
  shares atoms,
  min_out atoms,
  deadline bigint,
  earmarked atoms,
  state text NOT NULL CHECK (state IN ('OPEN','PAID','CANCELLED','CLOSED')),
  reason text,
  estimated_atoms atoms,
  shortfall_atoms atoms,
  unwind_pool text,
  payout_atoms atoms,
  closing_tx hash32,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (vault, request_id)
);
CREATE INDEX redemption_requests_group ON redemption_requests (group_id, request_id);

-- One signed authorization entry is good for one `unwind_for_exit(member, id, pool)`; its nonce stops a second use.
CREATE TABLE redemption_consents (
  id bigserial PRIMARY KEY,
  vault text NOT NULL,
  request_id bigint NOT NULL,
  pool text NOT NULL,
  auth_entry text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
