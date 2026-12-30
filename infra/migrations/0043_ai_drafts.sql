-- A form filled by asking. Kept here: who asked, where, what kind of form, which rules were in force and which messages
-- the values were read from. Never a word or a value: both are read again from the messages when the form is opened.
CREATE TABLE ai_drafts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id      uuid NOT NULL REFERENCES ai_turns ON DELETE CASCADE,
  owner        uuid NOT NULL REFERENCES users,
  group_id     uuid REFERENCES groups,
  kind         text NOT NULL CHECK (kind IN ('RULES', 'PAYMENT', 'REQUEST', 'DEPOSIT')),
  -- Of the rules in force when it was made; null where there were none.
  rules_hash   hash32,
  -- Whom the question's username named then, so that a name that changed hands is not filled.
  person       uuid REFERENCES users,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  -- An action's draft fills a form once.
  used_at      timestamptz,
  replaced_at  timestamptz,
  CHECK (kind NOT IN ('RULES', 'DEPOSIT') OR group_id IS NOT NULL)
);
-- One open draft a person.
CREATE UNIQUE INDEX ai_drafts_open ON ai_drafts (owner) WHERE replaced_at IS NULL;
CREATE INDEX ai_drafts_turn ON ai_drafts (turn_id);
CREATE INDEX ai_drafts_expiry ON ai_drafts (expires_at);

-- Which message each field was read from, or kept empty by. A private question is no message: the turn stands for it.
CREATE TABLE ai_draft_sources (
  draft_id    uuid NOT NULL REFERENCES ai_drafts ON DELETE CASCADE,
  message_id  uuid NOT NULL,
  rule        text NOT NULL CHECK (rule IN ('', 'minLiquidBps', 'poolShareBps', 'maxAction', 'maxPeriodSpend', 'agentBudget', 'agentDays')),
  coin        text NOT NULL CHECK (coin IN ('', 'USDC', 'XLM')),
  PRIMARY KEY (draft_id, message_id, rule, coin)
);

-- A draft goes when its turn is emptied, whoever emptied it, and when its owner's yes is taken back, which the eraser
-- also does for somebody who left. Both triggers are on AI tables alone: chat and leaving never wait for Sync.
CREATE FUNCTION ai_drafts_of_erased_turn() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM ai_drafts WHERE turn_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER ai_drafts_follow_turn AFTER UPDATE OF erased_at ON ai_turns
  FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL) EXECUTE FUNCTION ai_drafts_of_erased_turn();

CREATE FUNCTION ai_drafts_of_withdrawn_yes() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM ai_drafts WHERE owner = NEW.user_id AND group_id = NEW.group_id;
  RETURN NULL;
END $$;
CREATE TRIGGER ai_drafts_follow_yes AFTER UPDATE OF revoked_at ON ai_consents
  FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION ai_drafts_of_withdrawn_yes();

-- What the rules are read from: the messages every other read may give, for the running turn and its asker, noted as
-- read. All of them for thirty days, two hundred at most, so that nobody's differing figure is left out by a share of
-- places.
CREATE FUNCTION ai_draft_chat(p_turn uuid) RETURNS TABLE (id uuid, seq bigint, author uuid, said_at timestamptz, text text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH got AS (
    SELECT r.id, r.seq, r.author, r.occurred_at, r.text
      FROM ai_open_turn(p_turn) t JOIN ai_readable_messages r ON r.group_id = t.group_id
     WHERE t.kind IN ('GROUP', 'PRIVATE') AND r.id IS DISTINCT FROM (SELECT u.question_event FROM ai_turns u WHERE u.id = p_turn)
       AND r.occurred_at > statement_timestamp() - interval '30 days'
     ORDER BY r.seq DESC LIMIT 200),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref) SELECT p_turn, 'MESSAGE', got.id FROM got ON CONFLICT DO NOTHING)
  SELECT got.id, got.seq, got.author, got.occurred_at, got.text FROM got ORDER BY got.seq $$;

GRANT CREATE ON SCHEMA public TO sync_ai_owner;
ALTER FUNCTION ai_draft_chat(uuid) OWNER TO sync_ai_owner;
REVOKE CREATE ON SCHEMA public FROM sync_ai_owner;
REVOKE ALL ON FUNCTION ai_draft_chat(uuid), ai_drafts_of_erased_turn(), ai_drafts_of_withdrawn_yes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_draft_chat(uuid) TO sync_ai;
