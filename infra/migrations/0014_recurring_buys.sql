-- The DCA tables, as packages/dca `migrateDca` creates them, so that the API and the worker can rely on them.
CREATE TABLE IF NOT EXISTS dca_schedules (
  id text PRIMARY KEY,
  body jsonb NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CANCELLED','COMPLETED')),
  reason text,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS dca_slots (
  schedule_id text NOT NULL REFERENCES dca_schedules (id),
  slot integer NOT NULL CHECK (slot >= 0),
  action_key text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('CLAIMED','FILLED','FAILED','SKIPPED')),
  amount numeric(39,0) NOT NULL,
  order_body jsonb,
  reason text,
  tx_hash text,
  received numeric(39,0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (schedule_id, slot),
  CHECK (state <> 'CLAIMED' OR order_body IS NOT NULL));

-- A proposed recurring buy. Once every member approved `terms_hash`, a dca_schedules row with the same id runs it.
CREATE TABLE recurring_buys (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES groups,
  proposed_by uuid NOT NULL REFERENCES users,
  terms jsonb NOT NULL,
  terms_hash text NOT NULL,
  status text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','ACTIVE','STOPPED','CANCELLED')),
  reason text,
  stopped_by uuid REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX recurring_buys_group ON recurring_buys (group_id, created_at DESC);

-- One passkey approval per member, bound to the terms hash. `assertion` is kept so that it can be checked again.
CREATE TABLE recurring_approvals (
  buy_id uuid NOT NULL REFERENCES recurring_buys,
  user_id uuid NOT NULL REFERENCES users,
  terms_hash text NOT NULL,
  credential_id text NOT NULL,
  assertion jsonb NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (buy_id, user_id));

-- Written by a worker that can run recurring buys. Without a recent row the API offers none.
CREATE TABLE recurring_workers (
  venue text PRIMARY KEY,
  agent text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now());
