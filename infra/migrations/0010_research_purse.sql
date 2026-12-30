-- Reservation ledger of the research purse. It holds no member money and references no vault, share or deposit table.
CREATE TABLE research_reservations (
  request_key text PRIMARY KEY CHECK (request_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  purse_id text NOT NULL,
  purse_account text NOT NULL,
  service_id text NOT NULL,
  developer_run boolean NOT NULL,
  mode text NOT NULL CHECK (mode IN ('X402','MPP_CHARGE','MPP_SESSION')),
  state text NOT NULL CHECK (state IN ('RESERVED','PAYING','UNCERTAIN','SETTLED','RELEASED')),
  resource text NOT NULL,
  method text NOT NULL,
  network text NOT NULL,
  asset text NOT NULL,
  recipient text NOT NULL,
  amount atoms NOT NULL CHECK (amount > 0),
  quote_expires_at timestamptz NOT NULL,
  quote_hash hash32 NOT NULL,
  payment jsonb,
  tx_hash hash32 UNIQUE,
  valid_until_ledger bigint,
  paid_atoms atoms CHECK (paid_atoms <= amount),
  settled_ledger bigint,
  content_hash hash32,
  reason text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (state <> 'SETTLED' OR (paid_atoms IS NOT NULL AND tx_hash IS NOT NULL AND settled_ledger IS NOT NULL))
);
CREATE INDEX research_reservations_purse ON research_reservations (purse_id, created_at);
