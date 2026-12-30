-- A TX_STATE event now also says what the transaction was, when the server knows, and whether the ledger proved that it
-- expired without any effect. Events already written stay as they are.
CREATE OR REPLACE FUNCTION emit_tx_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_finality text; v_action text;
BEGIN
  IF NEW.group_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.state = NEW.state) THEN RETURN NEW; END IF;
  v_finality := CASE WHEN NEW.state IN ('CONFIRMED','RECONCILED') THEN 'CONFIRMED' WHEN NEW.state IN ('REJECTED','FAILED') THEN 'FAILED'
    WHEN NEW.state = 'UNKNOWN' THEN 'UNKNOWN' ELSE 'PENDING' END;
  -- Action keys: sponsor:<user>:<operation id or activate-...>, redeem:<vault>:<request>:<step[-hash]>:<attempt>.
  v_action := CASE NEW.kind
    WHEN 'SPONSORED' THEN CASE WHEN split_part(NEW.action_key, ':', 3) LIKE 'activate-%' THEN 'MANDATE_ACTIVATE'
      ELSE (SELECT o.kind FROM operations o WHERE o.id::text = split_part(NEW.action_key, ':', 3) AND o.user_id::text = split_part(NEW.action_key, ':', 2)) END
    WHEN 'REDEMPTION' THEN 'REDEMPTION_' || upper(split_part(split_part(NEW.action_key, ':', 4), '-', 1))
    ELSE NEW.kind END;
  PERFORM append_system_event(NEW.group_id, 'TX_STATE', jsonb_build_object(
    'executionId', NEW.id, 'transaction', NEW.tx_hash, 'txHash', NEW.tx_hash, 'state', NEW.state, 'finality', v_finality,
    'ledger', CASE WHEN v_finality = 'CONFIRMED' AND jsonb_typeof(NEW.effect->'ledger') = 'number' THEN NEW.effect->'ledger' ELSE 'null'::jsonb END,
    'action', v_action,
    -- Only these codes are written after the ledger showed that the envelope can no longer take effect and did not.
    'expired', NEW.state = 'FAILED' AND COALESCE(NEW.denial_code IN ('EXPIRED_NOT_INCLUDED','EXPIRED_UNSENT','EXPIRED_NONCE_UNUSED'), false)), NULL);
  RETURN NEW;
END $$;
