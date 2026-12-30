-- Every held withdrawal transaction an operator settled: who, when, why, and what the chain showed then. One per
-- execution, written in the same database transaction that ends it, and never changed.
CREATE TABLE withdrawal_resolutions (
  execution_id uuid PRIMARY KEY REFERENCES executions,
  operator text NOT NULL CHECK (length(operator) BETWEEN 1 AND 80),
  outcome text NOT NULL CHECK (outcome IN ('paid','cancelled','not-landed')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER withdrawal_resolutions_immutable BEFORE UPDATE OR DELETE ON withdrawal_resolutions FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- A lending agent's move that did not turn out as expected holds the group until an operator has looked. One row per
-- such execution the operator looked at: who, why in words the group reads, and the figures shown. Never changed, so a
-- later mismatch is not covered and holds the group again.
CREATE TABLE agent_hold_reviews (
  execution_id uuid PRIMARY KEY REFERENCES executions,
  group_id uuid NOT NULL REFERENCES groups,
  operator text NOT NULL CHECK (length(operator) BETWEEN 1 AND 80),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER agent_hold_reviews_immutable BEFORE UPDATE OR DELETE ON agent_hold_reviews FOR EACH ROW EXECUTE FUNCTION forbid_change();
