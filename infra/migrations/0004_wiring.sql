-- Group contracts, work that must start after a commit, agent run records and server-written group events.
ALTER TABLE operations ADD COLUMN subject text;

-- Addresses are derived before anything is deployed; groups.mandate, authority and vault are set only once all three are
-- read back from the chain with the pinned code. Founders are fixed here because the constructor takes them.
CREATE TABLE group_contracts (
  group_id uuid PRIMARY KEY REFERENCES groups,
  founders text[] NOT NULL,
  asset text NOT NULL,
  mandate text NOT NULL UNIQUE,
  authority text NOT NULL UNIQUE,
  vault text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The agent's confirmed root lease per mandate epoch.
CREATE TABLE group_leases (
  group_id uuid NOT NULL REFERENCES groups,
  epoch bigint NOT NULL,
  mandate_hash hash32 NOT NULL,
  lease_id numeric(20,0) NOT NULL,
  PRIMARY KEY (group_id, epoch)
);

-- Holds member chat text verbatim: every read joins memberships.
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES groups,
  requested_by uuid NOT NULL REFERENCES users,
  record jsonb NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('ALLOW','DENY','HOLD','REFUSED')),
  reasons text[] NOT NULL,
  execution_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_runs_group ON agent_runs (group_id, created_at DESC);

-- Written by triggers in the same transaction as the row that needs a workflow; drained by the workflow worker.
CREATE TABLE work_outbox (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('FUNDING','EXECUTION')),
  key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  UNIQUE (kind, key)
);
CREATE INDEX work_outbox_waiting ON work_outbox (id) WHERE started_at IS NULL;

CREATE FUNCTION queue_funding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO work_outbox (kind, key) VALUES ('FUNDING', NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER deposit_intents_work AFTER INSERT ON deposit_intents FOR EACH ROW EXECUTE FUNCTION queue_funding();

CREATE FUNCTION queue_execution() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO work_outbox (kind, key) VALUES ('EXECUTION', NEW.action_key) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER executions_work AFTER INSERT ON executions FOR EACH ROW WHEN (NEW.kind = 'AGENT_EXECUTE') EXECUTE FUNCTION queue_execution();

-- A group event written by the server itself (actor 'system'). The group row lock keeps sequence numbers gapless.
CREATE FUNCTION append_system_event(p_group uuid, p_kind text, p_payload jsonb, p_key text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_seq bigint;
BEGIN
  UPDATE groups SET next_seq = next_seq + 1 WHERE id = p_group RETURNING next_seq - 1 INTO v_seq;
  IF v_seq IS NULL THEN RETURN; END IF;
  IF p_key IS NOT NULL AND EXISTS (SELECT 1 FROM chat_events WHERE group_id = p_group AND actor = 'system' AND client_key = p_key) THEN
    UPDATE groups SET next_seq = next_seq - 1 WHERE id = p_group;
    RETURN;
  END IF;
  INSERT INTO chat_events (id, group_id, seq, kind, actor, payload, client_key) VALUES (gen_random_uuid(), p_group, v_seq, p_kind, 'system', p_payload, p_key);
  PERFORM pg_notify('sync_chat_events', p_group::text);
END $$;

CREATE FUNCTION emit_tx_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_finality text;
BEGIN
  IF NEW.group_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.state = NEW.state) THEN RETURN NEW; END IF;
  v_finality := CASE WHEN NEW.state IN ('CONFIRMED','RECONCILED') THEN 'CONFIRMED' WHEN NEW.state IN ('REJECTED','FAILED') THEN 'FAILED'
    WHEN NEW.state = 'UNKNOWN' THEN 'UNKNOWN' ELSE 'PENDING' END;
  PERFORM append_system_event(NEW.group_id, 'TX_STATE', jsonb_build_object(
    'executionId', NEW.id, 'transaction', NEW.tx_hash, 'txHash', NEW.tx_hash, 'state', NEW.state, 'finality', v_finality,
    'ledger', CASE WHEN v_finality = 'CONFIRMED' AND jsonb_typeof(NEW.effect->'ledger') = 'number' THEN NEW.effect->'ledger' ELSE 'null'::jsonb END), NULL);
  RETURN NEW;
END $$;
CREATE TRIGGER executions_events AFTER INSERT OR UPDATE ON executions FOR EACH ROW EXECUTE FUNCTION emit_tx_state();
