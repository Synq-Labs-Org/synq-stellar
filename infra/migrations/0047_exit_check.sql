-- The exit check: what each rehearsal of "take everything out" found. Nothing here moves, signs or changes money, and no
-- address is kept: a row names a person only by their user id, and leaving a group or closing an account clears it.
CREATE TABLE exit_check_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id    uuid NOT NULL REFERENCES groups,
  started_at  timestamptz NOT NULL DEFAULT now(),
  -- Null while it runs, and for good where the process stopped in the middle.
  finished_at timestamptz,
  ledger      bigint,
  -- Why not even the holders could be read.
  failed      text,
  calls       int
);
CREATE INDEX exit_check_runs_group ON exit_check_runs (group_id, started_at DESC);

CREATE TABLE exit_check_results (
  run_id   uuid NOT NULL REFERENCES exit_check_runs ON DELETE CASCADE,
  n        int NOT NULL,
  -- Null for a holder who is not a member of the group.
  user_id  uuid REFERENCES users,
  state    text NOT NULL CHECK (state IN ('CAN_LEAVE', 'CANNOT_LEAVE', 'NOTHING_IN', 'NOT_CHECKED')),
  reasons  text[] NOT NULL DEFAULT '{}',
  why      text,
  usdc     numeric(39, 0),
  xlm      numeric(39, 0),
  shares   numeric(39, 0),
  locked   numeric(39, 0),
  ledger   bigint,
  warnings text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (run_id, n),
  CHECK ((state = 'CANNOT_LEAVE') = (cardinality(reasons) > 0) OR user_id IS NULL)
);
CREATE INDEX exit_check_results_user ON exit_check_results (user_id);

-- Takes a person's name and figures off their results, in one group or (with null) in all. What stays says only that
-- some holder could or could not leave.
CREATE FUNCTION exit_check_forget(of_user uuid, of_group uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM exit_check_results r USING exit_check_runs x
   WHERE x.id = r.run_id AND r.user_id = of_user AND r.state = 'NOTHING_IN' AND (of_group IS NULL OR x.group_id = of_group);
  UPDATE exit_check_results r
     SET user_id = NULL, reasons = '{}', why = NULL, usdc = NULL, xlm = NULL, shares = NULL, locked = NULL, warnings = '{}'
    FROM exit_check_runs x
   WHERE x.id = r.run_id AND r.user_id = of_user AND (of_group IS NULL OR x.group_id = of_group);
END $$;

CREATE FUNCTION exit_check_left() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM exit_check_forget(NEW.user_id, NEW.group_id);
  RETURN NEW;
END $$;
CREATE TRIGGER exit_check_left AFTER UPDATE OF status ON memberships FOR EACH ROW WHEN (NEW.status = 'LEFT')
  EXECUTE FUNCTION exit_check_left();
