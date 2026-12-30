-- Chat cards about money. Written by the database in the same transaction as the change they report, only for states that
-- were read from a chain, and keyed so that the same fact is announced once however often a row is written again.

CREATE FUNCTION emit_deposit_cards() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state IN ('SOURCE_CONFIRMED','DEST_CONFIRMED') AND OLD.state <> NEW.state THEN
    PERFORM append_system_event(NEW.group_id, 'FUNDING_STATE', jsonb_build_object(
      'intentId', NEW.id, 'memberId', NEW.user_id, 'state', NEW.state, 'amountAtoms', NEW.expected_atoms::text), 'funding:' || NEW.id || ':' || NEW.state);
  END IF;
  -- Set only from the confirmed receipt of the return.
  IF NEW.body->'progress'->>'recoveredTx' IS NOT NULL AND OLD.body->'progress'->>'recoveredTx' IS NULL THEN
    PERFORM append_system_event(NEW.group_id, 'FUNDING_STATE', jsonb_build_object(
      'intentId', NEW.id, 'memberId', NEW.user_id, 'state', 'RETURNED', 'amountAtoms', NEW.body->'progress'->>'recoveredAtoms',
      'txHash', NEW.body->'progress'->>'recoveredTx'), 'funding:' || NEW.id || ':RETURNED');
  END IF;
  -- The credit columns are written only from the vault's own event.
  IF NEW.credit_tx IS NOT NULL AND OLD.credit_tx IS NULL THEN
    PERFORM append_system_event(NEW.group_id, 'SHARES_CREDITED', jsonb_build_object(
      'intentId', NEW.id, 'memberId', NEW.user_id, 'amountAtoms', NEW.credited_atoms::text, 'shares', NEW.credited_shares::text,
      'txHash', NEW.credit_tx), 'credited:' || NEW.id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deposit_intents_cards AFTER UPDATE ON deposit_intents FOR EACH ROW EXECUTE FUNCTION emit_deposit_cards();

-- A request's reason and estimate move with every look and are not announced. What is: that it exists, that money was set
-- aside for it, and how it ended.
CREATE FUNCTION emit_redemption_cards() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_user uuid; v_base jsonb; v_key text;
BEGIN
  IF NEW.member IS NULL THEN RETURN NEW; END IF;
  SELECT u.id INTO v_user FROM users u JOIN memberships m ON m.user_id = u.id AND m.group_id = NEW.group_id WHERE u.smart_account = NEW.member LIMIT 1;
  v_base := jsonb_build_object('requestId', NEW.request_id::text, 'memberId', v_user);
  v_key := 'redeem:' || NEW.vault || ':' || NEW.request_id || ':';
  IF TG_OP = 'INSERT' AND NEW.state = 'OPEN' THEN
    PERFORM append_system_event(NEW.group_id, 'REDEEM_STATE', v_base || jsonb_build_object('state', 'REQUESTED'), v_key || 'requested');
  END IF;
  IF NEW.state = 'OPEN' AND NEW.earmarked > 0 AND (TG_OP = 'INSERT' OR NEW.earmarked > OLD.earmarked) THEN
    PERFORM append_system_event(NEW.group_id, 'REDEEM_STATE', v_base || jsonb_build_object('state', 'SET_ASIDE', 'amountAtoms', NEW.earmarked::text),
      v_key || 'set-aside:' || NEW.earmarked);
  END IF;
  IF NEW.state <> 'OPEN' AND (TG_OP = 'INSERT' OR OLD.state <> NEW.state) THEN
    PERFORM append_system_event(NEW.group_id, 'REDEEM_STATE', v_base || jsonb_build_object(
      'state', NEW.state, 'amountAtoms', CASE WHEN NEW.state = 'PAID' THEN NEW.payout_atoms::text END, 'txHash', NEW.closing_tx), v_key || NEW.state);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER redemption_requests_cards AFTER INSERT OR UPDATE ON redemption_requests FOR EACH ROW EXECUTE FUNCTION emit_redemption_cards();
