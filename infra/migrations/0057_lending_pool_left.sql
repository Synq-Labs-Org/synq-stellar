-- A lending pool the agent saw fail its review badly enough to leave. Nothing is lent into it for a day after that was last
-- seen, so a pool that flickers cannot make the agent pull out and lend again over and over. About the pool, no group.
CREATE TABLE lending_pool_left (pool text PRIMARY KEY, left_at timestamptz NOT NULL DEFAULT now());
