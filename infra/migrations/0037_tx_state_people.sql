-- A TX_STATE event now also names the member whose signed operation it is, when the database knows, and a withdrawal step
-- the worker takes for a coin group is named by the step rather than by its request. Events already written stay as they
-- are. This runs inside the write of an execution, so nothing here may be able to fail: no value is cast, and whatever
-- cannot be found is left out.
CREATE OR REPLACE FUNCTION emit_tx_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_finality text; v_action text; v_member uuid;
BEGIN
  IF NEW.group_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.state = NEW.state) THEN RETURN NEW; END IF;
  v_finality := CASE WHEN NEW.state IN ('CONFIRMED','RECONCILED') THEN 'CONFIRMED' WHEN NEW.state IN ('REJECTED','FAILED') THEN 'FAILED'
    WHEN NEW.state = 'UNKNOWN' THEN 'UNKNOWN' ELSE 'PENDING' END;
  -- Action keys: sponsor:<user>:<operation id or activate-...>, redeem:<vault>:<request>:<step[-hash]>:<attempt>,
  -- asset-withdrawal:<vault>:<member>:<request>:<step>:<attempt>.
  IF NEW.kind = 'SPONSORED' AND split_part(NEW.action_key, ':', 3) LIKE 'activate-%' THEN
    v_action := 'MANDATE_ACTIVATE';
  ELSIF NEW.kind = 'SPONSORED' THEN
    SELECT o.kind, o.user_id INTO v_action, v_member FROM operations o
      WHERE o.id::text = split_part(NEW.action_key, ':', 3) AND o.user_id::text = split_part(NEW.action_key, ':', 2);
  ELSIF NEW.kind = 'REDEMPTION' THEN
    v_action := 'REDEMPTION_' || upper(split_part(split_part(NEW.action_key, ':', CASE WHEN NEW.action_key LIKE 'asset-withdrawal:%' THEN 5 ELSE 4 END), '-', 1));
  ELSE
    v_action := NEW.kind;
  END IF;
  PERFORM append_system_event(NEW.group_id, 'TX_STATE', jsonb_build_object(
    'executionId', NEW.id, 'transaction', NEW.tx_hash, 'txHash', NEW.tx_hash, 'state', NEW.state, 'finality', v_finality,
    'ledger', CASE WHEN v_finality = 'CONFIRMED' AND jsonb_typeof(NEW.effect->'ledger') = 'number' THEN NEW.effect->'ledger' ELSE 'null'::jsonb END,
    'action', v_action,
    -- Only these codes are written after the ledger showed that the envelope can no longer take effect and did not.
    'expired', NEW.state = 'FAILED' AND COALESCE(NEW.denial_code IN ('EXPIRED_NOT_INCLUDED','EXPIRED_UNSENT','EXPIRED_NONCE_UNUSED'), false))
    || CASE WHEN v_member IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('memberId', v_member) END, NULL);
  RETURN NEW;
END $$;
