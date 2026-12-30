-- Idempotency records for HTTP mutations. `scope` is the authenticated user, or a hash of the client IP before login.
CREATE TABLE api_idempotency (
  scope text NOT NULL,
  key text NOT NULL,
  request_digest hash32 NOT NULL,
  -- IN_PROGRESS: claimed, no result yet. UNKNOWN: the handler failed unexpectedly, so the effect may or may not exist.
  state text NOT NULL CHECK (state IN ('IN_PROGRESS','DONE','UNKNOWN')),
  -- NULL on DONE when the response held a secret and must not be stored.
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);
CREATE INDEX api_idempotency_created ON api_idempotency (created_at);
