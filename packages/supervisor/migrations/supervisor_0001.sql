-- Snapshot locks, task lineage and activity traces of the supervisor.
CREATE TABLE supervisor_vaults (
  network_id text NOT NULL,
  vault text NOT NULL,
  generation bigint NOT NULL DEFAULT 0,
  settled_ledger bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (network_id, vault)
);
CREATE TABLE supervisor_claims (
  task_id text PRIMARY KEY,
  network_id text NOT NULL,
  vault text NOT NULL,
  snapshot_hash text NOT NULL,
  generation bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('PLANNED','EXECUTING','SETTLED','ABANDONED')),
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (network_id, vault) REFERENCES supervisor_vaults
);
-- At most one open plan per vault, whatever the application does.
CREATE UNIQUE INDEX supervisor_claims_open ON supervisor_claims (network_id, vault) WHERE state IN ('PLANNED','EXECUTING');
CREATE TABLE supervisor_tasks (
  task_id text PRIMARY KEY,
  parent_id text REFERENCES supervisor_tasks (task_id),
  root_id text NOT NULL,
  role text NOT NULL,
  depth int NOT NULL,
  capabilities text[] NOT NULL,
  status text NOT NULL,
  reason text,
  tool_calls int NOT NULL,
  cost_units int NOT NULL,
  duration_ms int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX supervisor_tasks_root ON supervisor_tasks (root_id);
CREATE TABLE supervisor_traces (
  task_id text PRIMARY KEY,
  network_id text NOT NULL,
  vault text NOT NULL,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
