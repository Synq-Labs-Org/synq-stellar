-- "What I understood" and "You two differ". Neither is a vote, a signature or a preference: no money or rules code reads
-- these tables. Words are never copied: both point at chat messages, which are read again through the readable view, so a
-- yes taken back, an erased message or a member who left takes the quote and the mark away at once. Closed to `sync_ai`.

-- What the model pointed at in a turn: which message the turn read, and which stretch of it.
CREATE TABLE ai_turn_wishes (
  turn_id    uuid NOT NULL REFERENCES ai_turns ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES chat_events,
  start      int NOT NULL CHECK (start >= 0),
  stop       int NOT NULL CHECK (stop > start),
  topic      text NOT NULL CHECK (topic IN ('GOAL', 'TIMING', 'TASTE_FOR_RISK', 'THINGS_TO_AVOID', 'HOW_TO_EXPLAIN')),
  PRIMARY KEY (turn_id, message_id, start, stop)
);

-- One person's own figure for one rule field. A null figure was withdrawn or taken away; the row stays so that older
-- words do not bring it back.
CREATE TABLE ai_marks (
  group_id     uuid NOT NULL REFERENCES groups,
  user_id      uuid NOT NULL REFERENCES users,
  rule         text NOT NULL DEFAULT 'minLiquidBps' CHECK (rule = 'minLiquidBps'),
  coin         text NOT NULL CHECK (coin IN ('USDC', 'XLM')),
  bps          int CHECK (bps BETWEEN 0 AND 10000),
  source_event uuid NOT NULL REFERENCES chat_events,
  revision     int NOT NULL DEFAULT 1,
  -- When the figure was last said, moved or withdrawn: only words written later replace it.
  set_at       timestamptz NOT NULL,
  moved        boolean NOT NULL DEFAULT false,
  window_start timestamptz NOT NULL DEFAULT '-infinity',
  window_moves int NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id, rule, coin)
);

-- A field on which two marks have differed: only then is "You agree" worth showing.
CREATE TABLE ai_mark_fields (
  group_id uuid NOT NULL REFERENCES groups,
  rule     text NOT NULL DEFAULT 'minLiquidBps' CHECK (rule = 'minLiquidBps'),
  coin     text NOT NULL CHECK (coin IN ('USDC', 'XLM')),
  PRIMARY KEY (group_id, rule, coin)
);

-- A rules form may also be filled from marks that are equal. Such a draft belongs to no turn.
ALTER TABLE ai_drafts ALTER COLUMN turn_id DROP NOT NULL;
ALTER TABLE ai_drafts ADD COLUMN marks_coin text CHECK (marks_coin IN ('USDC', 'XLM'));
ALTER TABLE ai_drafts ADD CONSTRAINT ai_drafts_from CHECK ((turn_id IS NULL) = (marks_coin IS NOT NULL));

-- As for the other tables that start something: nothing new for a closed account.
CREATE TRIGGER open_account_ai_marks BEFORE INSERT ON ai_marks FOR EACH ROW EXECUTE FUNCTION refuse_closed_account('user_id');
