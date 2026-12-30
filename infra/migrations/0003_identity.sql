-- WebAuthn signature counter on the credential itself. It was kept as 'COUNTER:<credential_id>:<n>' in the purpose of
-- consumed challenge rows. Both tables are locked so no counter is written between the copy and the rewrite.
LOCK TABLE challenges, credentials IN ACCESS EXCLUSIVE MODE;

ALTER TABLE credentials ADD COLUMN sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count BETWEEN 0 AND 4294967295);

-- Credential ids are base64url, so ':' separates the three parts.
UPDATE credentials c SET sign_count = k.last FROM (
  SELECT split_part(purpose, ':', 2) AS credential_id, max(split_part(purpose, ':', 3)::bigint) AS last
  FROM challenges WHERE purpose ~ '^COUNTER:[A-Za-z0-9_-]+:[0-9]+$' GROUP BY 1
) k WHERE c.credential_id = k.credential_id;

-- Only rows whose value was carried over are rewritten; anything else is left as it was.
UPDATE challenges h SET purpose = 'CONSUMED' FROM credentials c
  WHERE h.consumed_at IS NOT NULL AND h.purpose ~ '^COUNTER:[A-Za-z0-9_-]+:[0-9]+$' AND split_part(h.purpose, ':', 2) = c.credential_id;

-- A passkey approval the server prepared and is waiting to be signed. `id` is its single-use challenge. The execution it
-- produces, if any, has action_key 'sponsor:<user_id>:<id>'.
CREATE TABLE operations (
  id uuid PRIMARY KEY REFERENCES challenges,
  user_id uuid NOT NULL REFERENCES users,
  group_id uuid REFERENCES groups,
  kind text NOT NULL,
  approval jsonb NOT NULL,
  -- Account operations only: when the credential list was last made to follow the chain after this operation ended.
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operations_unsynced ON operations (user_id) WHERE group_id IS NULL AND synced_at IS NULL;

CREATE INDEX executions_action_prefix ON executions (action_key text_pattern_ops);
