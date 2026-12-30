-- When each background service last finished a pass, so that a stopped one can be seen. One row for each service; a
-- service that never ran here has none. The writer says how long its own silence may be, from how often it looks.
CREATE TABLE worker_passes (
  service text PRIMARY KEY,
  finished_at timestamptz NOT NULL DEFAULT now(),
  stale_after_secs integer NOT NULL CHECK (stale_after_secs > 0));
