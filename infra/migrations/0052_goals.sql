-- Goals friends collect towards. The goal contract holds the money and is the record of it; these rows keep the title,
-- the note and who is who, and are brought up to date from the ledger.
CREATE TABLE goals (
  id hash32 PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES groups,
  contract text NOT NULL,
  creator_id uuid NOT NULL REFERENCES users,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  -- The terms the id is the hash of, amounts and times as strings.
  terms jsonb NOT NULL,
  -- Member address to user id, as it was when the goal was made.
  member_ids jsonb NOT NULL,
  payee_user uuid REFERENCES users,
  -- Asked as "pay this from the vault": shown as a question, filled from shares. The contract knows no difference.
  from_vault boolean NOT NULL DEFAULT false,
  -- User ids of members who said "not me". No money is involved.
  declined jsonb NOT NULL DEFAULT '[]',
  -- Member address to what went back to them after the goal closed, as seen.
  returned jsonb NOT NULL DEFAULT '{}',
  state text NOT NULL CHECK (state IN ('PREPARED','OPEN','PAID','CANCELLED','DROPPED')),
  raised numeric(39,0) NOT NULL DEFAULT 0 CHECK (raised >= 0),
  full_at bigint NOT NULL DEFAULT 0,
  -- Member address to what the contract holds of theirs.
  givers jsonb NOT NULL DEFAULT '{}',
  synced_ledger bigint NOT NULL DEFAULT 0,
  -- When the ledger was last asked.
  synced_at timestamptz,
  -- The operation that creates it.
  operation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX goals_group ON goals (group_id, created_at);
CREATE INDEX goals_unfinished ON goals (updated_at) WHERE state IN ('PREPARED','OPEN','CANCELLED');

-- Which signed operations are a goal's.
CREATE TABLE goal_operations (
  operation_id uuid PRIMARY KEY,
  goal_id hash32 NOT NULL REFERENCES goals,
  user_id uuid NOT NULL REFERENCES users,
  kind text NOT NULL,
  -- When it was prepared: a later one of the same kind replaces it.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX goal_operations_member ON goal_operations (user_id, goal_id);
