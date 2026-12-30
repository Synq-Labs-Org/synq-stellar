-- State of the scheduled storage upkeep job (packages/storage-lifecycle). The chain is authoritative for every
-- lifetime; these rows are what was last read, what was sent and what it may have cost. Additive only.
CREATE TABLE storage_upkeep_lock (
  id int PRIMARY KEY CHECK (id = 1),
  owner uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

-- A send is recorded before it leaves. Nothing new is sent while one is PENDING.
CREATE TABLE storage_upkeep_sends (
  id bigserial PRIMARY KEY,
  tx_hash hash32 NOT NULL UNIQUE,
  source text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('restore','extend')),
  labels text[] NOT NULL,
  key_ids text[] NOT NULL,
  xdr text NOT NULL,
  stroops atoms NOT NULL,
  max_time bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('PENDING','CONFIRMED','FAILED','EXPIRED','UNKNOWN_OUTCOME')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  resolved_at timestamptz
);
CREATE INDEX storage_upkeep_sends_pending ON storage_upkeep_sends (id) WHERE state = 'PENDING';
CREATE INDEX storage_upkeep_sends_created ON storage_upkeep_sends (created_at);

CREATE TABLE storage_upkeep_entries (
  key_id text PRIMARY KEY,
  label text NOT NULL,
  contract text,
  role text NOT NULL,
  shared boolean NOT NULL,
  state text NOT NULL CHECK (state IN ('live','archived','absent','unknown')),
  live_until bigint,
  latest_ledger bigint NOT NULL,
  remaining bigint,
  size int NOT NULL,
  priority int,
  observed_at timestamptz NOT NULL,
  last_extended_at timestamptz,
  last_extended_tx hash32
);
CREATE INDEX storage_upkeep_entries_contract ON storage_upkeep_entries (contract, live_until);
CREATE INDEX storage_upkeep_entries_soonest ON storage_upkeep_entries (priority, remaining);

CREATE TABLE storage_upkeep_runs (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  status text NOT NULL,
  alarm text,
  detail text,
  latest_ledger bigint,
  planned_stroops atoms,
  spent_stroops atoms,
  transactions int
);
