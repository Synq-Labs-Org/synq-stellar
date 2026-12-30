-- Sync tells the group when something needs them. These tables remember what was said, so that one happening is said
-- once, whatever restarts or however many copies of the API run. Nothing here moves, signs, pauses or changes money.
--
-- Operator switches, off until somebody turns them on. No row means off, and a kind is on only while its own row and
-- 'ALL' are both on. The API reads them before every round, so no new build is needed. From a superuser's psql:
--   INSERT INTO watch_switches (scope, is_on, reason) VALUES ('ALL', true, 'why'), ('CASH_LOW', true, 'why')
--   ON CONFLICT (scope) DO UPDATE SET is_on = EXCLUDED.is_on, reason = EXCLUDED.reason, changed_at = now();
CREATE TABLE watch_switches (
  scope      text PRIMARY KEY CHECK (scope IN ('ALL', 'HELD', 'CASH_LOW', 'ENDING', 'AGENT_REFUSED', 'PROPOSAL_WAITING',
    'SERVICE_STOPPED', 'CANNOT_CHECK', 'POOL_STOPPED', 'BACKSTOP_SHORT', 'LENT_OUT', 'FREE_LOW', 'POOL_CODE')),
  is_on      boolean NOT NULL DEFAULT false,
  reason     text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- One happening. A row is written in the same transaction as its chat card, so neither exists without the other.
-- A null group is a notice about Sync itself, which is shown by the API and never posted to a chat.
CREATE TABLE watch_episodes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id    uuid REFERENCES groups,
  kind        text NOT NULL,
  subject     text NOT NULL,
  stage       smallint NOT NULL DEFAULT 0,
  since       timestamptz NOT NULL,
  -- When the row was written, by the database's clock, for an operator looking.
  opened_at   timestamptz NOT NULL DEFAULT now(),
  -- Chain close time in seconds where the chain is what was read, else database time in seconds.
  opened_mark bigint NOT NULL,
  facts       jsonb NOT NULL,
  closed_at   timestamptz,
  ended       text CHECK (ended IN ('OVER', 'SUPERSEDED')),
  CHECK ((closed_at IS NULL) = (ended IS NULL))
);
CREATE UNIQUE INDEX watch_episodes_open ON watch_episodes
  (coalesce(group_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, subject) WHERE closed_at IS NULL;
-- An end date is said once at each distance, also after a restart or a clock that jumped back.
CREATE UNIQUE INDEX watch_episodes_ending ON watch_episodes (group_id, subject, stage) WHERE kind = 'ENDING';
CREATE INDEX watch_episodes_latest ON watch_episodes (group_id, kind, opened_mark);

-- A first reading that still needs a second one before anything is said.
CREATE TABLE watch_pending (
  scope      text NOT NULL,
  kind       text NOT NULL,
  subject    text NOT NULL,
  direction  text NOT NULL CHECK (direction IN ('OPEN', 'CLOSE')),
  -- The moment of the first reading, in seconds, and of the latest.
  first_mark bigint NOT NULL,
  last_mark  bigint NOT NULL,
  PRIMARY KEY (scope, kind, subject)
);

-- What was last read for a group. An older reading never takes back a newer one.
CREATE TABLE watch_groups (
  group_id     uuid PRIMARY KEY REFERENCES groups,
  ledger       bigint,
  close_secs   bigint,
  -- Seconds, by the database's clock: when a read was last tried, last went well, and first failed since then.
  tried_at     bigint,
  read_at      bigint,
  failed_since bigint,
  failures     int NOT NULL DEFAULT 0,
  -- Which pools and coins the group was last known to have money in or to name in its rules.
  exposure     jsonb
);

CREATE TABLE watch_chain (
  one        boolean PRIMARY KEY DEFAULT true CHECK (one),
  ledger     bigint NOT NULL,
  close_secs bigint NOT NULL,
  -- Seconds, by the database's clock: when the chain was last seen to have moved.
  seen_at    bigint NOT NULL
);

-- Each time the agent was refused. A plan's ID is the hash of its contents, so the same refusal twice is one row in
-- `plans`; this counts both. No key, check or reference here may ever make the agent's own write fail.
CREATE TABLE watch_refusals (
  id       bigserial PRIMARY KEY,
  group_id uuid NOT NULL,
  reasons  text[] NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX watch_refusals_group ON watch_refusals (group_id, at);

-- Before the insert, so that it also counts a refusal whose plan row already exists.
CREATE FUNCTION watch_count_refusal() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$ BEGIN
  INSERT INTO watch_refusals (group_id, reasons) VALUES (NEW.group_id, NEW.reasons);
  RETURN NEW;
END $$;
CREATE TRIGGER plans_watch_refusal BEFORE INSERT ON plans FOR EACH ROW WHEN (NEW.decision = 'DENY')
  EXECUTE FUNCTION watch_count_refusal();
