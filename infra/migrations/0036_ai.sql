-- What Sync's AI keeps, and the only way it reads. Chat and money never depend on anything here: no table outside the
-- AI refers to these, and nothing here is a trigger on a table of chat, groups or money.
--
-- AI reads use a second login, `sync_ai`, which can run the read functions below and nothing else. It is made without a
-- password, so nobody can sign in as it until an installation gives it one: make a random one, keep it in `.secrets`,
-- and set it from a superuser's psql with `\password sync_ai`, which never sends the password itself. Migrations are run
-- by a superuser, as everywhere here.

CREATE TABLE ai_switches (
  scope      text NOT NULL CHECK (scope IN ('ALL', 'GROUP', 'PERSON')),
  scope_id   uuid NOT NULL,
  is_on      boolean NOT NULL,
  changed_by uuid REFERENCES users,
  reason     text NOT NULL CHECK (reason IN ('MEMBER', 'OPERATOR', 'INCIDENT', 'BUDGET')),
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, scope_id),
  CHECK ((scope = 'ALL') = (scope_id = '00000000-0000-0000-0000-000000000000'))
);

-- The groups the operator has let in. Members switch Sync on and off inside this.
CREATE TABLE ai_allowed_groups (group_id uuid PRIMARY KEY REFERENCES groups, allowed_at timestamptz NOT NULL DEFAULT now());

-- One person's yes that Sync may read what they write in one group, from that moment on, and the one question the yes
-- was asked for, which they wrote just before it.
CREATE TABLE ai_consents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id       uuid NOT NULL REFERENCES groups,
  user_id        uuid NOT NULL REFERENCES users,
  notice_version int NOT NULL CHECK (notice_version > 0),
  granted_at     timestamptz NOT NULL DEFAULT now(),
  question_event uuid REFERENCES chat_events,
  revoked_at     timestamptz
);
CREATE UNIQUE INDEX ai_consents_live ON ai_consents (group_id, user_id) WHERE revoked_at IS NULL;

-- One question and its answer. The rights of every read come from this row. A GROUP question is its chat message and is
-- not copied; everything of the other kinds is seen by the asker only and is stored sealed.
CREATE TABLE ai_turns (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           text NOT NULL CHECK (kind IN ('GROUP', 'PRIVATE', 'CATCH_UP', 'UNDERSTAND')),
  group_id       uuid REFERENCES groups,
  asker          uuid NOT NULL REFERENCES users,
  client_key     text NOT NULL CHECK (length(client_key) BETWEEN 1 AND 128),
  question_event uuid REFERENCES chat_events,
  question       text CHECK (question LIKE 'enc1:%'),
  answer         text,
  catch_window   text CHECK (catch_window IN ('SINCE_YESTERDAY', 'LAST_WEEK', 'LAST_200')),
  state          text NOT NULL CHECK (state IN ('QUEUED', 'RUNNING', 'DONE', 'FAILED', 'STOPPED', 'REFUSED')),
  reason         text CHECK (reason ~ '^[A-Z_]{1,40}$'),
  -- The API process that runs it, so that a second one cannot end it.
  owner          text CHECK (length(owner) BETWEEN 1 AND 128),
  created_at     timestamptz NOT NULL DEFAULT now(),
  deadline_at    timestamptz,
  ended_at       timestamptz,
  expires_at     timestamptz NOT NULL DEFAULT now() + interval '90 days',
  erased_at      timestamptz,
  wrong_by       uuid REFERENCES users,
  wrong_at       timestamptz,
  CHECK ((kind = 'GROUP') = (question_event IS NOT NULL)),
  CHECK (kind = 'PRIVATE' OR group_id IS NOT NULL),
  CHECK (kind = 'PRIVATE' OR question IS NULL),
  CHECK (kind <> 'PRIVATE' OR question IS NOT NULL OR erased_at IS NOT NULL),
  CHECK ((kind = 'CATCH_UP') = (catch_window IS NOT NULL)),
  CHECK (kind = 'GROUP' OR answer LIKE 'enc1:%'),
  CHECK (erased_at IS NULL OR (question IS NULL AND answer IS NULL)),
  CHECK (state <> 'RUNNING' OR deadline_at IS NOT NULL)
);
-- An empty group counts as equal here, so a private question sent twice is one turn.
CREATE UNIQUE INDEX ai_turns_once ON ai_turns (asker, kind, group_id, client_key) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX ai_turns_message ON ai_turns (question_event);
-- A question the group sees and one only its asker sees have places of their own, so that nobody can tell from a wait
-- that somebody is asking in private.
CREATE UNIQUE INDEX ai_turns_one_running ON ai_turns (asker, (kind = 'GROUP')) WHERE state = 'RUNNING';
CREATE UNIQUE INDEX ai_turns_group_running ON ai_turns (group_id) WHERE state = 'RUNNING' AND kind = 'GROUP';
CREATE INDEX ai_turns_open ON ai_turns (created_at) WHERE state IN ('QUEUED', 'RUNNING');
CREATE INDEX ai_turns_group ON ai_turns (group_id, created_at DESC);
CREATE INDEX ai_turns_asker ON ai_turns (asker, created_at DESC);
CREATE INDEX ai_turns_expiry ON ai_turns (expires_at) WHERE erased_at IS NULL;

-- Everything Claude was given in a turn, cited or not. Ids only. The read functions write it themselves.
CREATE TABLE ai_turn_reads (
  turn_id  uuid NOT NULL REFERENCES ai_turns ON DELETE CASCADE,
  kind     text NOT NULL CHECK (kind IN ('QUESTION', 'MESSAGE', 'WISH', 'PREFERENCE', 'TURN')),
  -- A message, wish or turn; for a PREFERENCE its owner, with the revision.
  ref      uuid NOT NULL,
  revision int NOT NULL DEFAULT 0,
  PRIMARY KEY (turn_id, kind, ref, revision)
);
CREATE INDEX ai_turn_reads_ref ON ai_turn_reads (ref);

-- One row for each request to Claude, in nano-dollars (1 USD = 1 000 000 000).
CREATE TABLE ai_calls (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turn_id     uuid REFERENCES ai_turns ON DELETE SET NULL,
  group_id    uuid REFERENCES groups,
  asker       uuid NOT NULL REFERENCES users,
  role        text NOT NULL CHECK (role IN ('TALK', 'UNDERSTAND', 'CRITIC')),
  state       text NOT NULL CHECK (state IN ('RESERVED', 'SETTLED', 'UNCERTAIN', 'RELEASED')),
  reserved    bigint NOT NULL CHECK (reserved > 0),
  spent       bigint CHECK (spent >= 0),
  sent_bytes  int NOT NULL CHECK (sent_bytes >= 0),
  usage       jsonb,
  stop_reason text CHECK (length(stop_reason) <= 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  settled_at  timestamptz,
  CHECK ((state = 'RESERVED') = (spent IS NULL))
);
CREATE INDEX ai_calls_time ON ai_calls (created_at);
CREATE INDEX ai_calls_turn ON ai_calls (turn_id);
CREATE INDEX ai_calls_open ON ai_calls (turn_id) WHERE state = 'RESERVED';

-- Wishes in a person's own words. A wish seen by one person alone is sealed.
CREATE TABLE ai_wishes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audience      text NOT NULL CHECK (audience IN ('GROUP', 'PERSON')),
  group_id      uuid REFERENCES groups,
  owner_user_id uuid NOT NULL REFERENCES users,
  topic         text NOT NULL CHECK (topic IN ('GOAL', 'TIMING', 'TASTE_FOR_RISK', 'THINGS_TO_AVOID', 'HOW_TO_EXPLAIN')),
  state         text NOT NULL CHECK (state IN ('SUGGESTED', 'CONFIRMED')),
  written_by    text NOT NULL CHECK (written_by IN ('PERSON', 'MODEL')),
  body          text NOT NULL CHECK (length(body) > 0),
  source_event  uuid REFERENCES chat_events,
  revision      int NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  confirmed_at  timestamptz,
  confirmed_by  uuid REFERENCES users,
  expires_at    timestamptz NOT NULL,
  CHECK ((audience = 'GROUP') = (group_id IS NOT NULL)),
  CHECK (CASE audience WHEN 'PERSON' THEN body LIKE 'enc1:%' ELSE length(body) <= 280 END),
  CHECK ((state = 'CONFIRMED') = (confirmed_at IS NOT NULL)),
  CHECK (confirmed_by IS NOT DISTINCT FROM CASE WHEN state = 'CONFIRMED' THEN owner_user_id END),
  -- The model only points at words of a message the whole group has read.
  CHECK (written_by = 'PERSON' OR (audience = 'GROUP' AND source_event IS NOT NULL))
);
CREATE INDEX ai_wishes_group ON ai_wishes (group_id, owner_user_id);
CREATE INDEX ai_wishes_owner ON ai_wishes (owner_user_id);
CREATE INDEX ai_wishes_source ON ai_wishes (source_event);
CREATE INDEX ai_wishes_expiry ON ai_wishes (expires_at);

-- What a CHECK cannot see: whose words a wish holds, what may never change, and how many a person may have.
CREATE FUNCTION ai_wishes_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.audience, NEW.group_id, NEW.owner_user_id, NEW.written_by, NEW.source_event)
       IS DISTINCT FROM (OLD.id, OLD.audience, OLD.group_id, OLD.owner_user_id, OLD.written_by, OLD.source_event)
       OR (OLD.state = 'CONFIRMED' AND NEW.state <> 'CONFIRMED') THEN
      RAISE EXCEPTION 'this part of a wish cannot change';
    END IF;
  ELSIF NEW.source_event IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM chat_events e WHERE e.id = NEW.source_event AND e.kind = 'MESSAGE' AND e.actor = NEW.owner_user_id::text
       AND NOT (e.payload ? 'erased') AND (NEW.group_id IS NULL OR e.group_id = NEW.group_id)
       AND (NEW.written_by = 'PERSON' OR strpos(e.payload->>'text', NEW.body) > 0)) THEN
    RAISE EXCEPTION 'a wish holds only words of its owner';
  END IF;
  -- Counted under the owner's lock, so that two at once cannot both be the last one.
  IF TG_OP = 'INSERT' OR NEW.state <> OLD.state THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ai-wish:' || NEW.owner_user_id, 0));
    IF (SELECT count(*) FROM ai_wishes w WHERE w.owner_user_id = NEW.owner_user_id AND w.state = NEW.state AND w.id <> NEW.id
          AND w.audience = NEW.audience AND w.group_id IS NOT DISTINCT FROM NEW.group_id AND w.expires_at > statement_timestamp())
       >= (CASE NEW.state WHEN 'CONFIRMED' THEN 20 ELSE 5 END) THEN
      RAISE EXCEPTION 'too many wishes';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ai_wishes_guard BEFORE INSERT OR UPDATE ON ai_wishes FOR EACH ROW EXECUTE FUNCTION ai_wishes_guard();

-- Messages Sync must not read any more, such as a planted text. The chat still shows them.
CREATE TABLE ai_blocked_sources (
  event_id uuid PRIMARY KEY REFERENCES chat_events,
  cause    text NOT NULL CHECK (cause IN ('INCIDENT', 'PERSON')),
  blocked_at timestamptz NOT NULL DEFAULT now()
);

-- What was erased, ids only, so that it is erased again after a restore.
CREATE TABLE ai_erasures (
  id         bigserial PRIMARY KEY,
  table_name text NOT NULL CHECK (table_name IN ('ai_turns', 'ai_wishes', 'preferences')),
  row_id     uuid NOT NULL,
  cause      text NOT NULL CHECK (cause IN ('PERSON', 'LEFT', 'MESSAGE', 'EXPIRED', 'INCIDENT')),
  erased_at  timestamptz NOT NULL DEFAULT now()
);

-- Two roles: one owns the read functions and may read only what they need; the other signs in and may only run them.
-- Roles belong to the whole server, so another database may have made them already.
DO $roles$
BEGIN
  BEGIN
    CREATE ROLE sync_ai_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  BEGIN
    CREATE ROLE sync_ai LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname IN ('sync_ai', 'sync_ai_owner')
       AND (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
            OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))) THEN
    RAISE EXCEPTION 'sync_ai or sync_ai_owner already exists with more rights than it may have';
  END IF;
END $roles$;

-- Closed by default, now and for whatever is made later: Postgres would otherwise let everyone run every new function.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
DO $temp$ BEGIN EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()); END $temp$;

GRANT USAGE ON SCHEMA public TO sync_ai, sync_ai_owner;
GRANT SELECT (id, group_id, seq, kind, actor, payload, occurred_at) ON chat_events TO sync_ai_owner;
GRANT SELECT (group_id, user_id, status, joined_at) ON memberships TO sync_ai_owner;
GRANT SELECT (id, username) ON users TO sync_ai_owner;
GRANT SELECT ON preferences, ai_switches, ai_allowed_groups, ai_consents, ai_turns, ai_turn_reads, ai_wishes, ai_blocked_sources TO sync_ai_owner;
GRANT INSERT ON ai_turn_reads TO sync_ai_owner;

-- What may be read of chat at all: written by someone who is a member now, has said yes since they last joined, and
-- wrote it after saying yes, or is the question the yes was asked for.
CREATE VIEW ai_readable_messages AS
  SELECT e.group_id, e.id, e.seq, m.user_id AS author, e.occurred_at, e.payload->>'text' AS text
    FROM chat_events e
    JOIN memberships m ON m.group_id = e.group_id AND m.user_id::text = e.actor AND m.status = 'ACTIVE'
    JOIN ai_consents c ON c.group_id = m.group_id AND c.user_id = m.user_id AND c.revoked_at IS NULL
     AND c.granted_at >= m.joined_at AND e.occurred_at >= m.joined_at AND (e.occurred_at >= c.granted_at OR e.id = c.question_event)
   WHERE e.kind = 'MESSAGE' AND NOT (e.payload ? 'erased')
     AND NOT EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = e.id);

CREATE VIEW ai_usable_wishes AS
  SELECT w.id, w.audience, w.group_id, w.owner_user_id, w.topic, w.body, w.confirmed_at
    FROM ai_wishes w
   WHERE w.state = 'CONFIRMED' AND w.expires_at > statement_timestamp()
     AND (w.audience = 'PERSON' OR EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = w.group_id AND m.user_id = w.owner_user_id
            AND m.status = 'ACTIVE' AND w.confirmed_at >= m.joined_at))
     AND NOT EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = w.source_event)
     AND NOT EXISTS (SELECT 1 FROM chat_events e WHERE e.id = w.source_event AND e.payload ? 'erased');

-- Wishes with a figure, which the app already keeps: each member's newest confirmed one.
CREATE VIEW ai_usable_preferences AS
  SELECT p.group_id, p.user_id, p.revision, p.body, p.confirmed_at
    FROM (SELECT DISTINCT ON (group_id, user_id) group_id, user_id, revision, body, confirmed_at FROM preferences
           WHERE confirmed_at IS NOT NULL ORDER BY group_id, user_id, revision DESC) p
    JOIN memberships m ON m.group_id = p.group_id AND m.user_id = p.user_id AND m.status = 'ACTIVE' AND p.confirmed_at >= m.joined_at
   WHERE p.confirmed_at > statement_timestamp() - interval '180 days';

-- Whether this person may ask now: everything on, and for a group, let in, switched on, a member and one who has said
-- yes since they last joined, since the question itself goes to Claude. A question about no group is for members of a
-- group that was let in.
CREATE FUNCTION ai_may_ask(p_user uuid, p_group uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'ALL' AND s.is_on)
     AND EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'PERSON' AND s.scope_id = p_user AND s.is_on)
     AND EXISTS (SELECT 1 FROM ai_allowed_groups a JOIN memberships m ON m.group_id = a.group_id AND m.user_id = p_user AND m.status = 'ACTIVE'
           WHERE p_group IS NULL OR a.group_id = p_group)
     AND (p_group IS NULL OR (
           EXISTS (SELECT 1 FROM ai_switches s WHERE s.scope = 'GROUP' AND s.scope_id = p_group AND s.is_on)
       AND EXISTS (SELECT 1 FROM memberships m JOIN ai_consents c ON c.group_id = m.group_id AND c.user_id = m.user_id
             WHERE m.group_id = p_group AND m.user_id = p_user AND m.status = 'ACTIVE'
               AND c.revoked_at IS NULL AND c.granted_at >= m.joined_at))) $$;

-- Exactly one row while the turn may read; no row otherwise. Every read starts here. A turn made before its asker last
-- joined reads nothing.
CREATE FUNCTION ai_open_turn(p_turn uuid) RETURNS TABLE (kind text, group_id uuid, asker uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  SELECT t.kind, t.group_id, t.asker FROM ai_turns t
   WHERE t.id = p_turn AND t.state = 'RUNNING' AND statement_timestamp() < t.deadline_at AND ai_may_ask(t.asker, t.group_id)
     AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = t.group_id AND m.user_id = t.asker AND m.joined_at > t.created_at) $$;

-- Whether everything a turn read may still be read by this audience. An older answer used again must also have had a
-- question that may be read; the question of the running turn only has to be there.
CREATE FUNCTION ai_reads_ok(p_turn uuid, p_kind text, p_group uuid, p_asker uuid, p_reused boolean) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM ai_turn_reads r WHERE r.turn_id = p_turn AND NOT CASE
      WHEN r.kind = 'QUESTION' AND NOT p_reused THEN
        EXISTS (SELECT 1 FROM chat_events e WHERE e.id = r.ref AND NOT (e.payload ? 'erased'))
        AND NOT EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = r.ref)
      WHEN r.kind IN ('QUESTION', 'MESSAGE') THEN
        EXISTS (SELECT 1 FROM ai_readable_messages m WHERE m.id = r.ref AND m.group_id = p_group)
      WHEN r.kind = 'WISH' THEN
        EXISTS (SELECT 1 FROM ai_usable_wishes w WHERE w.id = r.ref
                  AND (w.group_id = p_group OR (w.audience = 'PERSON' AND w.owner_user_id = p_asker AND p_kind = 'PRIVATE')))
      WHEN r.kind = 'PREFERENCE' THEN
        EXISTS (SELECT 1 FROM ai_usable_preferences p WHERE p.group_id = p_group AND p.user_id = r.ref AND p.revision = r.revision)
      ELSE EXISTS (SELECT 1 FROM ai_turns o WHERE o.id = r.ref AND o.erased_at IS NULL AND o.wrong_at IS NULL)
    END) $$;

-- The question of this turn. A group question is the chat message itself; a private one comes back sealed.
CREATE FUNCTION ai_question(p_turn uuid) RETURNS TABLE (message_id uuid, text text, sealed text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH got AS (
    SELECT e.id AS message_id, e.payload->>'text' AS text, u.question AS sealed
      FROM ai_open_turn(p_turn) t JOIN ai_turns u ON u.id = p_turn
      LEFT JOIN chat_events e ON e.id = u.question_event AND NOT (e.payload ? 'erased')
       AND NOT EXISTS (SELECT 1 FROM ai_blocked_sources b WHERE b.event_id = e.id)
     WHERE e.id IS NOT NULL OR u.question IS NOT NULL),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref) SELECT p_turn, 'QUESTION', got.message_id FROM got
             WHERE got.message_id IS NOT NULL ON CONFLICT DO NOTHING)
  SELECT got.message_id, got.text, got.sealed FROM got $$;

CREATE FUNCTION ai_recent_chat(p_turn uuid) RETURNS TABLE (id uuid, seq bigint, author uuid, said_at timestamptz, text text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH got AS (
    SELECT r.id, r.seq, r.author, r.occurred_at, r.text
      FROM ai_open_turn(p_turn) t JOIN ai_readable_messages r ON r.group_id = t.group_id
     WHERE t.kind IN ('GROUP', 'PRIVATE') AND r.id IS DISTINCT FROM (SELECT u.question_event FROM ai_turns u WHERE u.id = p_turn)
     ORDER BY r.seq DESC LIMIT 12),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref) SELECT p_turn, 'MESSAGE', got.id FROM got ON CONFLICT DO NOTHING)
  SELECT got.id, got.seq, got.author, got.occurred_at, got.text FROM got ORDER BY got.seq DESC $$;

-- Word matching over the newest 5,000 readable messages: most words first, then newest. While others match too, one
-- author gets at most four places in ten; places then left over go to whoever matched least. `matches` says how many
-- there were. With no words, no days and no message to start before, nothing is returned. MATERIALIZED, because the text
-- of every message would otherwise be prepared again for each word, twice over.
CREATE FUNCTION ai_search_chat(p_turn uuid, p_words text[], p_from timestamptz, p_to timestamptz, p_before uuid, p_limit int)
RETURNS TABLE (id uuid, seq bigint, author uuid, said_at timestamptz, text text, words_found int, matches bigint)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH w AS MATERIALIZED (SELECT DISTINCT normalize(lower(btrim(x)), NFKC) AS word FROM unnest(p_words[1:6]) x WHERE length(btrim(x)) BETWEEN 2 AND 40),
  asked AS (SELECT least(greatest(coalesce(p_limit, 10), 1), 50) AS wanted,
              coalesce(cardinality(p_words), 0) = 0 AND (p_from IS NOT NULL OR p_to IS NOT NULL OR p_before IS NOT NULL) AS by_place),
  seen AS MATERIALIZED (
    SELECT r.id, r.seq, r.author, r.occurred_at, r.text, normalize(lower(r.text), NFKC) AS plain
      FROM ai_open_turn(p_turn) t JOIN ai_readable_messages r ON r.group_id = t.group_id
     WHERE t.kind IN ('GROUP', 'PRIVATE') AND r.id IS DISTINCT FROM (SELECT u.question_event FROM ai_turns u WHERE u.id = p_turn)
       AND (p_from IS NULL OR r.occurred_at >= p_from) AND (p_to IS NULL OR r.occurred_at < p_to)
       AND (p_before IS NULL OR r.seq < (SELECT e.seq FROM chat_events e WHERE e.id = p_before AND e.group_id = t.group_id))
     ORDER BY r.seq DESC LIMIT 5000),
  hit AS MATERIALIZED (SELECT s.*, (SELECT count(*) FROM w WHERE strpos(s.plain, w.word) > 0)::int AS found FROM seen s),
  matched AS (
    SELECT h.*, row_number() OVER (PARTITION BY h.author ORDER BY h.found DESC, h.seq DESC) AS mine,
           count(*) OVER (PARTITION BY h.author) AS theirs, count(*) OVER () AS matches
      FROM hit h, asked a WHERE h.found > 0 OR a.by_place),
  got AS (
    SELECT m.* FROM matched m, asked a
     ORDER BY m.mine > ceil(a.wanted * 0.4), CASE WHEN m.mine > ceil(a.wanted * 0.4) THEN m.theirs ELSE 0 END, m.found DESC, m.seq DESC
     LIMIT (SELECT wanted FROM asked)),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref) SELECT p_turn, 'MESSAGE', got.id FROM got ON CONFLICT DO NOTHING)
  SELECT got.id, got.seq, got.author, got.occurred_at, got.text, got.found, got.matches FROM got ORDER BY got.found DESC, got.seq DESC $$;

-- "Catch me up": the window of the turn, at most 200 messages and 24,000 letters, each cut at 400. Nobody gets more
-- than a third of either while others have messages. It says how many messages in the window Sync may not read.
CREATE FUNCTION ai_catch_up(p_turn uuid) RETURNS jsonb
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
    SELECT r.id, r.seq, r.author, r.occurred_at, left(r.text, 400) AS text, length(r.text) > 400 AS cut,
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
    'messages', coalesce((SELECT jsonb_agg(jsonb_build_object('id', g.id, 'author', g.author, 'at', g.occurred_at, 'text', g.text, 'cut', g.cut)
                                           ORDER BY g.seq) FROM got g), '[]'::jsonb),
    'from', coalesce((SELECT min(g.occurred_at) FROM got g), turn.since, (SELECT min(occurred_at) FROM said), statement_timestamp()),
    'to', coalesce((SELECT max(g.occurred_at) FROM got g), statement_timestamp()),
    'read', (SELECT count(*) FROM got),
    'mayNotRead', unread.n,
    'mostUnread', unread.n > (SELECT count(*) FROM got))
    FROM turn, unread $$;

-- Confirmed wishes this audience may see: the group's members' own, and in private also the asker's private ones.
CREATE FUNCTION ai_wishes(p_turn uuid)
RETURNS TABLE (source text, ref uuid, revision int, owner uuid, audience text, topic text, body text, confirmed_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH turn AS (SELECT * FROM ai_open_turn(p_turn) t WHERE t.kind IN ('GROUP', 'PRIVATE')),
  got AS (
    SELECT 'WISH' AS source, w.id AS ref, 0 AS revision, w.owner_user_id AS owner, w.audience, w.topic, w.body, w.confirmed_at
      FROM turn t JOIN ai_usable_wishes w
        ON w.group_id = t.group_id OR (t.kind = 'PRIVATE' AND w.audience = 'PERSON' AND w.owner_user_id = t.asker)
    UNION ALL
    SELECT 'PREFERENCE', p.user_id, p.revision, p.user_id, 'GROUP', NULL, p.body::text, p.confirmed_at
      FROM turn t JOIN ai_usable_preferences p ON p.group_id = t.group_id),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref, revision) SELECT p_turn, got.source, got.ref, got.revision FROM got ON CONFLICT DO NOTHING)
  SELECT got.source, got.ref, got.revision, got.owner, got.audience, got.topic, got.body, got.confirmed_at FROM got
   ORDER BY got.owner, got.confirmed_at, got.ref $$;

-- The running talk of this place: in a group the last day of its questions, in private the asker's own last week about
-- the same group or none. An older answer comes only while everything it was made from may still be read, and what it
-- was made from then counts as read by this turn too.
CREATE FUNCTION ai_talk(p_turn uuid)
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

-- Who is in the group and since when each one's words may be read; empty for those whose words are not. No display name:
-- names reach Claude only inside messages.
CREATE FUNCTION ai_members(p_turn uuid) RETURNS TABLE (user_id uuid, username text, read_since timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  SELECT m.user_id, u.username, c.granted_at
    FROM ai_open_turn(p_turn) t JOIN memberships m ON m.group_id = t.group_id AND m.status = 'ACTIVE' JOIN users u ON u.id = m.user_id
    LEFT JOIN ai_consents c ON c.group_id = m.group_id AND c.user_id = m.user_id AND c.revoked_at IS NULL AND c.granted_at >= m.joined_at
   ORDER BY m.joined_at, m.user_id $$;

-- For reading wishes: the asker's own readable messages, and nothing of anybody else.
CREATE FUNCTION ai_own_messages(p_turn uuid) RETURNS TABLE (id uuid, said_at timestamptz, text text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '500ms' AS $$
  WITH got AS (
    SELECT r.id, r.seq, r.occurred_at, r.text FROM ai_open_turn(p_turn) t
      JOIN ai_readable_messages r ON r.group_id = t.group_id AND r.author = t.asker
     WHERE t.kind = 'UNDERSTAND' ORDER BY r.seq DESC LIMIT 50),
  noted AS (INSERT INTO ai_turn_reads (turn_id, kind, ref) SELECT p_turn, 'MESSAGE', got.id FROM got ON CONFLICT DO NOTHING)
  SELECT got.id, got.occurred_at, got.text FROM got ORDER BY got.seq DESC $$;

-- The last test and the saving of the answer, in one statement, so that nothing is shown that could no longer be read.
-- Not for `sync_ai`: the API writes on its own connection.
CREATE FUNCTION ai_finish(p_turn uuid, p_answer text) RETURNS text LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE ai_turns t SET state = 'DONE', answer = p_answer, ended_at = statement_timestamp()
    FROM ai_open_turn(p_turn) o
   WHERE t.id = p_turn AND t.state = 'RUNNING' AND ai_reads_ok(p_turn, o.kind, o.group_id, o.asker, false);
  IF FOUND THEN RETURN 'DONE'; END IF;
  UPDATE ai_turns t SET state = 'FAILED', reason = 'SOURCE_GONE', ended_at = statement_timestamp()
   WHERE t.id = p_turn AND t.state = 'RUNNING' AND EXISTS (SELECT 1 FROM ai_open_turn(p_turn));
  IF FOUND THEN RETURN 'SOURCE_GONE'; END IF;
  UPDATE ai_turns t SET state = 'STOPPED', reason = CASE WHEN statement_timestamp() >= t.deadline_at THEN 'TIMED_OUT' ELSE 'STOPPED' END,
         ended_at = statement_timestamp()
   WHERE t.id = p_turn AND t.state = 'RUNNING';
  RETURN 'CLOSED';
END $$;

GRANT CREATE ON SCHEMA public TO sync_ai_owner;
ALTER VIEW ai_readable_messages OWNER TO sync_ai_owner;
ALTER VIEW ai_usable_wishes OWNER TO sync_ai_owner;
ALTER VIEW ai_usable_preferences OWNER TO sync_ai_owner;
ALTER FUNCTION ai_may_ask(uuid, uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_open_turn(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_reads_ok(uuid, text, uuid, uuid, boolean) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_question(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_recent_chat(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_search_chat(uuid, text[], timestamptz, timestamptz, uuid, int) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_catch_up(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_wishes(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_talk(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_members(uuid) OWNER TO sync_ai_owner;
ALTER FUNCTION ai_own_messages(uuid) OWNER TO sync_ai_owner;
REVOKE CREATE ON SCHEMA public FROM sync_ai_owner;

-- The whole of what `sync_ai` may do.
GRANT EXECUTE ON FUNCTION ai_open_turn(uuid), ai_question(uuid), ai_recent_chat(uuid),
  ai_search_chat(uuid, text[], timestamptz, timestamptz, uuid, int), ai_catch_up(uuid), ai_wishes(uuid), ai_talk(uuid),
  ai_members(uuid), ai_own_messages(uuid) TO sync_ai;
