-- A message can have its words erased, once, by the person who wrote it. Nothing else about any row can change, and no
-- row can be deleted. The eraser names itself for the length of its own transaction, so no other statement can do this
-- by accident.
CREATE FUNCTION chat_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.kind = 'MESSAGE' AND OLD.actor <> 'system' AND NOT (OLD.payload ? 'erased')
       AND NEW.payload = '{"text":"Message removed","erased":true}'::jsonb
       AND to_jsonb(NEW) - 'payload' = to_jsonb(OLD) - 'payload'
       AND current_setting('sync.eraser', true) = OLD.actor THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'immutable row in %', TG_TABLE_NAME;
END $$;
DROP TRIGGER chat_events_immutable ON chat_events;
CREATE TRIGGER chat_events_immutable BEFORE UPDATE OR DELETE ON chat_events FOR EACH ROW EXECUTE FUNCTION chat_events_guard();

ALTER TABLE direct_messages ADD COLUMN erased_at timestamptz;
CREATE FUNCTION direct_messages_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL AND NEW.body = 'Message removed'
       AND to_jsonb(NEW) - 'body' - 'erased_at' = to_jsonb(OLD) - 'body' - 'erased_at'
       AND current_setting('sync.eraser', true) = OLD.sender::text THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'immutable row in %', TG_TABLE_NAME;
END $$;
DROP TRIGGER direct_messages_immutable ON direct_messages;
CREATE TRIGGER direct_messages_immutable BEFORE UPDATE OR DELETE ON direct_messages FOR EACH ROW EXECUTE FUNCTION direct_messages_guard();

-- Which group messages were erased, in the order it happened, so that an open or returning stream can say so.
CREATE TABLE message_erasures (
  n bigserial PRIMARY KEY, group_id uuid NOT NULL REFERENCES groups, seq bigint NOT NULL, UNIQUE (group_id, seq));
CREATE INDEX message_erasures_group ON message_erasures (group_id, n);

-- Money must not start towards a group at the moment its owner leaves it. Leaving takes this lock alone; anything that
-- starts money on its way in shares it, then looks at the membership. Only somebody who has left is refused: money on
-- its way out is never asked.
CREATE FUNCTION refuse_money_from_leaver(of_group uuid, of_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('members:' || of_group::text, 0));
  IF EXISTS (SELECT 1 FROM memberships WHERE group_id = of_group AND user_id = of_user AND status = 'LEFT') THEN
    RAISE EXCEPTION 'this member has left the group' USING ERRCODE = 'SL001';
  END IF;
END $$;

CREATE FUNCTION deposit_intents_from_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refuse_money_from_leaver(NEW.group_id, NEW.user_id);
  RETURN NEW;
END $$;
CREATE TRIGGER deposit_intents_from_member BEFORE INSERT ON deposit_intents FOR EACH ROW EXECUTE FUNCTION deposit_intents_from_member();
-- An intent made while they were still in can be handed its burn later: that starts money too. Recording money already
-- sent, and taking it back, are never asked.
CREATE TRIGGER deposit_intents_burn_from_member BEFORE UPDATE OF body ON deposit_intents FOR EACH ROW
  WHEN ((OLD.body->'progress'->>'burnIssuedAt' IS NULL AND NEW.body->'progress'->>'burnIssuedAt' IS NOT NULL)
     OR (OLD.body->'progress'->>'signedBurn' IS NULL AND NEW.body->'progress'->>'signedBurn' IS NOT NULL))
  EXECUTE FUNCTION deposit_intents_from_member();

-- The tables below come from migrations that a database holding only the chat does not have.
DO $guard$
BEGIN
  IF to_regclass('operations') IS NOT NULL THEN
    CREATE FUNCTION executions_from_member() RETURNS trigger LANGUAGE plpgsql AS $body$
    DECLARE found record;
    BEGIN
      FOR found IN SELECT o.group_id, o.user_id FROM operations o
        WHERE 'sponsor:' || o.user_id || ':' || o.id = NEW.action_key AND o.group_id IS NOT NULL AND o.kind IN ('DEPOSIT', 'REGISTER_INTENT')
      LOOP
        PERFORM refuse_money_from_leaver(found.group_id, found.user_id);
      END LOOP;
      RETURN NEW;
    END $body$;
    CREATE TRIGGER executions_from_member BEFORE INSERT ON executions FOR EACH ROW EXECUTE FUNCTION executions_from_member();
  END IF;
  IF to_regclass('payment_intents') IS NOT NULL THEN
    CREATE FUNCTION payment_intents_from_member() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF NEW.state = 'SIGNED' AND OLD.state <> 'SIGNED' AND NEW.terms->'deposit'->>'groupId' IS NOT NULL THEN
        PERFORM refuse_money_from_leaver((NEW.terms->'deposit'->>'groupId')::uuid, NEW.user_id);
      END IF;
      RETURN NEW;
    END $body$;
    CREATE TRIGGER payment_intents_from_member BEFORE UPDATE OF state ON payment_intents FOR EACH ROW EXECUTE FUNCTION payment_intents_from_member();
  END IF;
END $guard$;
