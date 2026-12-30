-- "Only your words, from now on": what may be read again is only what was written, confirmed or asked under the yes in
-- force now, and earlier talk holds only what Sync's AI itself answered. An answer the app made by itself never is.
-- A member's own switch has three states. Off, set by them, is as much a no as taking the yes back. Never set (no row)
-- leaves the yes in a group to govern their words there; private questions still need it on.

-- Set when the answer a turn ended with is the model's. Every turn made before this, and every answer of the app, is not.
ALTER TABLE ai_turns ADD COLUMN by_model boolean NOT NULL DEFAULT false;

-- A reservation row is dated when it is inserted (after the budget lock is held), never when its transaction began.
ALTER TABLE ai_calls ALTER COLUMN created_at SET DEFAULT statement_timestamp();

-- The notice now also names what a person asked Sync to remember. No yes to the older notice covers that.
ALTER TABLE ai_consents ADD COLUMN revoked_reason text CHECK (revoked_reason IN ('MEMBER', 'NOTICE'));
UPDATE ai_consents SET revoked_at = statement_timestamp(), revoked_reason = 'NOTICE' WHERE revoked_at IS NULL AND notice_version < 2;
ALTER TABLE ai_switches ADD COLUMN notice_version int CHECK (notice_version IS NULL OR notice_version > 0);
CREATE TABLE ai_notice_versions (
  scope   text PRIMARY KEY CHECK (scope IN ('GROUP', 'PERSON')),
  version int NOT NULL CHECK (version > 0)
);
INSERT INTO ai_notice_versions (scope, version) VALUES ('GROUP', 2), ('PERSON', 1);
GRANT SELECT ON ai_notice_versions TO sync_ai_owner;
-- A switch turned on under the older notice counts as never set. One a person turned off stays off.
DELETE FROM ai_switches WHERE scope = 'PERSON' AND is_on;

-- The one place that says a person's own switch counts as ON: turned on under the present own notice.
CREATE VIEW ai_person_on AS
  SELECT s.scope_id AS user_id, s.changed_at, s.notice_version
    FROM ai_switches s
    JOIN ai_notice_versions v ON v.scope = 'PERSON'
   WHERE s.scope = 'PERSON' AND s.is_on AND s.notice_version >= v.version;

-- The one place that says whose words may be read in a group, and since when: a member now, who has said yes since they
-- last joined and has not switched their own switch off. `since` is the later of the yes and, after an off, of switching
-- on again. Whatever hands out a person's words reads this view, or a view made from it.
CREATE VIEW ai_speakers AS
  SELECT m.group_id, m.user_id, m.joined_at, c.granted_at, s.changed_at AS on_since, greatest(c.granted_at, s.changed_at) AS since,
         c.question_event
    FROM memberships m
    JOIN ai_consents c ON c.group_id = m.group_id AND c.user_id = m.user_id AND c.revoked_at IS NULL AND c.granted_at >= m.joined_at
    LEFT JOIN ai_switches s ON s.scope = 'PERSON' AND s.scope_id = m.user_id
   WHERE m.status = 'ACTIVE' AND s.is_on IS NOT FALSE;

-- The question the yes was asked for was written just before it, so it counts while the switch has not been off since.
CREATE OR REPLACE VIEW ai_readable_messages AS
  SELECT e.group_id, e.id, e.seq, p.user_id AS author, e.occurred_at, e.payload->>'text' AS text
    FROM chat_events e
    JOIN ai_speakers p ON p.group_id = e.group_id AND p.user_id::text = e.actor AND e.occurred_at >= p.joined_at
     AND (e.occurred_at >= p.since OR (e.id = p.question_event AND coalesce(p.on_since <= p.granted_at, true)))
   WHERE e.kind = 'MESSAGE' AND NOT (e.payload ? 'erased')
     AND NOT EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = e.id);

-- A wish with no group is its owner's alone and goes only with their own private questions: kept on purpose, it needs
-- their switch on and no date. A group's wish is read as its owner's words there: confirmed since the yes and the switch.
CREATE OR REPLACE VIEW ai_usable_wishes AS
  SELECT w.id, w.audience, w.group_id, w.owner_user_id, w.topic, w.body, w.confirmed_at
    FROM ai_wishes w
   WHERE w.state = 'CONFIRMED' AND w.expires_at > statement_timestamp()
     AND CASE w.audience
           WHEN 'PERSON' THEN EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = w.owner_user_id)
           ELSE EXISTS (SELECT 1 FROM ai_speakers p WHERE p.group_id = w.group_id AND p.user_id = w.owner_user_id AND w.confirmed_at >= p.since) END
     AND NOT EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = w.source_event)
     AND NOT EXISTS (SELECT 1 FROM chat_events e WHERE e.id = w.source_event AND e.payload ? 'erased');

CREATE OR REPLACE VIEW ai_usable_preferences AS
  SELECT p.group_id, p.user_id, p.revision, p.body, p.confirmed_at
    FROM (SELECT DISTINCT ON (group_id, user_id) group_id, user_id, revision, body, confirmed_at FROM preferences
           WHERE confirmed_at IS NOT NULL ORDER BY group_id, user_id, revision DESC) p
    JOIN ai_speakers s ON s.group_id = p.group_id AND s.user_id = p.user_id AND p.confirmed_at >= s.since
   WHERE p.confirmed_at > statement_timestamp() - interval '180 days';

CREATE OR REPLACE FUNCTION ai_members(p_turn uuid) RETURNS TABLE (user_id uuid, username text, read_since timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  SELECT m.user_id, u.username, p.since
    FROM ai_open_turn(p_turn) t JOIN memberships m ON m.group_id = t.group_id AND m.status = 'ACTIVE' JOIN users u ON u.id = m.user_id
    LEFT JOIN ai_speakers p ON p.group_id = m.group_id AND p.user_id = m.user_id
   ORDER BY m.joined_at, m.user_id $$;

-- As before, but in a group an asker who never set their own switch may ask: their yes governs.
CREATE OR REPLACE FUNCTION ai_may_ask(p_user uuid, p_group uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'ALL' AND s.is_on)
     AND NOT EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'PERSON' AND s.scope_id = p_user AND NOT s.is_on)
     AND (p_group IS NOT NULL OR EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = p_user))
     AND EXISTS (SELECT 1 FROM ai_allowed_groups a JOIN memberships m ON m.group_id = a.group_id AND m.user_id = p_user AND m.status = 'ACTIVE'
           WHERE p_group IS NULL OR a.group_id = p_group)
     AND (p_group IS NULL OR (
           EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'GROUP' AND s.scope_id = p_group AND s.is_on)
       AND EXISTS (SELECT 1 FROM memberships m JOIN ai_consents c ON c.group_id = m.group_id AND c.user_id = m.user_id
             WHERE m.group_id = p_group AND m.user_id = p_user AND m.status = 'ACTIVE'
               AND c.revoked_at IS NULL AND c.granted_at >= m.joined_at))) $$;

-- As before, and what only its asker sees (a private question, a catch-up) needs their own switch on.
CREATE OR REPLACE FUNCTION ai_open_turn(p_turn uuid) RETURNS TABLE (kind text, group_id uuid, asker uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  SELECT t.kind, t.group_id, t.asker FROM ai_turns t
   WHERE t.id = p_turn AND t.state = 'RUNNING' AND statement_timestamp() < t.deadline_at AND ai_may_ask(t.asker, t.group_id)
     AND (t.kind IN ('GROUP', 'UNDERSTAND')
          OR EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = t.asker))
     AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = t.group_id AND m.user_id = t.asker AND m.joined_at > t.created_at) $$;

GRANT CREATE ON SCHEMA public TO sync_ai_owner;
ALTER VIEW ai_person_on OWNER TO sync_ai_owner;
ALTER VIEW ai_speakers OWNER TO sync_ai_owner;
REVOKE CREATE ON SCHEMA public FROM sync_ai_owner;

-- As before, and it also gives the whole text of each message, so that what the words say is read before they are cut.
CREATE OR REPLACE FUNCTION ai_catch_up(p_turn uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH turn AS (
    SELECT t.group_id, u.catch_window, CASE u.catch_window
             WHEN 'SINCE_YESTERDAY' THEN statement_timestamp() - interval '1 day'
             WHEN 'LAST_WEEK' THEN statement_timestamp() - interval '7 days' END AS since
      FROM ai_open_turn(p_turn) t JOIN ai_turns u ON u.id = p_turn WHERE t.kind = 'CATCH_UP'),
  said AS (
    SELECT e.id, e.occurred_at FROM turn JOIN chat_events e ON e.group_id = turn.group_id
     WHERE e.kind = 'MESSAGE' AND e.actor <> 'system' AND NOT (e.payload ? 'erased') AND (turn.since IS NULL OR e.occurred_at >= turn.since)
     ORDER BY e.seq DESC LIMIT (SELECT CASE WHEN catch_window = 'LAST_200' THEN 200 END FROM turn)),
  mine AS (
    SELECT r.id, r.seq, r.author, r.occurred_at, left(r.text, 400) AS text, r.text AS whole, length(r.text) > 400 AS cut,
           row_number() OVER theirs AS nth, sum(length(left(r.text, 400))) OVER theirs AS letters
      FROM turn JOIN ai_readable_messages r ON r.group_id = turn.group_id JOIN said s ON s.id = r.id
    WINDOW theirs AS (PARTITION BY r.author ORDER BY r.seq DESC)),
  ranked AS (
    SELECT m.*, row_number() OVER first AS place, sum(length(m.text)) OVER first AS total FROM mine m
    WINDOW first AS (ORDER BY m.nth > 200 / 3 OR m.letters > 24000 / 3, m.seq DESC)),
  got AS (SELECT * FROM ranked WHERE place <= 200 AND total <= 24000),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref) SELECT p_turn, 'MESSAGE', got.id FROM got ON CONFLICT DO NOTHING),
  unread AS (SELECT count(*) AS n FROM said s WHERE NOT EXISTS (SELECT 1 FROM mine m WHERE m.id = s.id))
  SELECT jsonb_build_object(
    'messages', coalesce((SELECT jsonb_agg(jsonb_build_object('id', g.id, 'author', g.author, 'at', g.occurred_at, 'text', g.text, 'cut', g.cut, 'whole', g.whole)
                                           ORDER BY g.seq) FROM got g), '[]'::jsonb),
    'from', coalesce((SELECT min(g.occurred_at) FROM got g), turn.since, (SELECT min(occurred_at) FROM said), statement_timestamp()),
    'to', coalesce((SELECT max(g.occurred_at) FROM got g), statement_timestamp()),
    'read', (SELECT count(*) FROM got),
    'mayNotRead', unread.n,
    'mostUnread', unread.n > (SELECT count(*) FROM got))
    FROM turn, unread $$;

CREATE OR REPLACE FUNCTION ai_talk(p_turn uuid)
RETURNS TABLE (id uuid, asker uuid, asked_at timestamptz, question text, sealed_question text, answer text, group_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH turn AS (SELECT * FROM ai_open_turn(p_turn) t WHERE t.kind IN ('GROUP', 'PRIVATE')),
  got AS (
    SELECT o.id, o.asker, o.created_at, e.payload->>'text' AS question, o.question AS sealed, o.answer, o.group_id
      FROM turn t JOIN ai_turns o ON o.kind = t.kind AND o.group_id IS NOT DISTINCT FROM t.group_id AND o.id <> p_turn
      LEFT JOIN chat_events e ON e.id = o.question_event
     WHERE o.state = 'DONE' AND o.answer IS NOT NULL AND o.erased_at IS NULL AND o.wrong_at IS NULL
       AND o.created_at > statement_timestamp() - CASE t.kind WHEN 'GROUP' THEN interval '24 hours' ELSE interval '7 days' END
       AND (t.kind = 'GROUP' OR o.asker = t.asker)
       -- Only what the AI itself answered, asked under the yes its asker gives now.
       AND o.by_model
       AND CASE WHEN o.group_id IS NULL
             THEN EXISTS (SELECT 1 FROM ai_person_on p WHERE p.user_id = o.asker AND o.created_at >= p.changed_at)
             ELSE EXISTS (SELECT 1 FROM ai_speakers p WHERE p.group_id = o.group_id AND p.user_id = o.asker AND o.created_at >= p.since) END
       AND (o.group_id IS NULL OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = o.group_id AND m.user_id = o.asker
                                            AND m.status = 'ACTIVE' AND m.joined_at <= o.created_at))
       AND ai_reads_ok(o.id, t.kind, t.group_id, t.asker, true)
     ORDER BY o.created_at DESC LIMIT 6),
  noted AS (
    INSERT INTO ai_turn_reads (turn_id, kind, ref, revision)
    SELECT p_turn, CASE r.kind WHEN 'QUESTION' THEN 'MESSAGE' ELSE r.kind END, r.ref, r.revision
      FROM got JOIN ai_turn_reads r ON r.turn_id = got.id
    UNION SELECT p_turn, 'TURN', got.id, 0 FROM got
    ON CONFLICT DO NOTHING)
  SELECT got.id, got.asker, got.created_at, got.question, got.sealed, got.answer, got.group_id FROM got ORDER BY got.created_at DESC $$;
