-- A confirmed TX_STATE event now also says what moved, where the ledger's own events said so (effect.moves) and they
-- came from the group's recorded vault in that vault's recorded coins. Events already written stay as they are. This runs
-- inside the write of an execution, so nothing here may be able to fail: the figures are read in a block of their own,
-- and whatever goes wrong there leaves them out. The lookups take no row locks and go by primary key.

-- The figures of one execution, or an empty object.
CREATE FUNCTION tx_state_amounts(p_group uuid, p_member uuid, p_effect jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE v_vault text; v_coins text[]; v_move jsonb; v_found int; v_leg jsonb; v_legs jsonb := '[]'; v_seen text[] := '{}'; v_own boolean := false;
  v_pool jsonb; v_bits text; v_hex text;
BEGIN
  IF jsonb_typeof(p_effect->'moves') IS DISTINCT FROM 'array' THEN RETURN '{}'; END IF;
  SELECT a.vault, ARRAY[a.usdc, a.xlm] INTO v_vault, v_coins FROM asset_groups a WHERE a.group_id = p_group;
  IF v_vault IS NULL THEN
    SELECT c.vault, ARRAY[c.asset] INTO v_vault, v_coins FROM group_contracts c WHERE c.group_id = p_group;
  END IF;
  IF v_vault IS NULL THEN RETURN '{}'; END IF;
  SELECT count(*), jsonb_agg(m)->0 INTO v_found, v_move FROM jsonb_array_elements(p_effect->'moves') m WHERE m->>'vault' = v_vault;
  IF v_found <> 1 OR v_move->>'move' IS NULL OR v_move->>'move' NOT IN ('deposit','take','free','pay_former','lend','unlend','expense')
    OR jsonb_typeof(v_move->'legs') IS DISTINCT FROM 'array' OR jsonb_array_length(v_move->'legs') NOT BETWEEN 1 AND 2 THEN RETURN '{}'; END IF;
  FOR v_leg IN SELECT * FROM jsonb_array_elements(v_move->'legs') LOOP
    -- stellar:<network>:<epoch>:<symbol[-issuer]>:<contract>:<decimals>
    IF jsonb_typeof(v_leg->'assetId') IS DISTINCT FROM 'string' OR jsonb_typeof(v_leg->'atoms') IS DISTINCT FROM 'string'
      OR (v_leg->>'assetId') !~ '^stellar:[0-9a-f]{64}:[A-Za-z0-9]{1,16}:[A-Za-z0-9]{1,12}(-G[A-Z2-7]{55})?:C[A-Z2-7]{55}:(0|[1-9][0-9]?)$'
      OR split_part(v_leg->>'assetId', ':', 5) <> ALL (v_coins) OR (v_leg->>'assetId') = ANY (v_seen)
      OR (v_leg->>'atoms') !~ '^[1-9][0-9]{0,38}$' THEN RETURN '{}'; END IF;
    IF (v_leg->>'atoms')::numeric > 170141183460469231731687303715884105727 THEN RETURN '{}'; END IF;
    v_seen := v_seen || (v_leg->>'assetId');
    v_legs := v_legs || jsonb_build_array(jsonb_build_object('assetId', v_leg->>'assetId', 'atoms', v_leg->>'atoms'));
  END LOOP;
  -- A payout that first took money back from pools counts only where every one of them is named as a pool in terms this
  -- group's vault has on record. In the terms' XDR the pools are the value between the `pools` and `price` keys.
  IF v_move ? 'pools' THEN
    IF v_move->>'move' NOT IN ('take','pay_former') OR jsonb_typeof(v_move->'pools') IS DISTINCT FROM 'array'
      OR jsonb_array_length(v_move->'pools') NOT BETWEEN 1 AND 4 THEN RETURN '{}'; END IF;
    FOR v_pool IN SELECT * FROM jsonb_array_elements(v_move->'pools') LOOP
      IF jsonb_typeof(v_pool) <> 'string' OR (v_pool #>> '{}') !~ '^C[A-Z2-7]{55}$' THEN RETURN '{}'; END IF;
      -- The address as text is base32 of a version byte, the 32 bytes the XDR holds, and a checksum.
      SELECT string_agg((strpos('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', substr(v_pool #>> '{}', c, 1)) - 1)::bit(5)::text, '' ORDER BY c)
        INTO v_bits FROM generate_series(1, 56) c;
      SELECT string_agg(to_hex(substr(v_bits, 9 + 4 * i, 4)::bit(4)::int), '' ORDER BY i) INTO v_hex FROM generate_series(0, 63) i;
      IF NOT EXISTS (
        SELECT 1 FROM asset_terms t,
          LATERAL (SELECT strpos(t.params_xdr, '0000000f00000005706f6f6c73000000') AS first,
                          strpos(t.params_xdr, '0000000f000000057072696365000000') AS after) at
        WHERE t.group_id = p_group AND at.first > 0 AND at.after > at.first
          -- An address value: its type, then the contract kind, then the bytes.
          AND strpos(substr(t.params_xdr, at.first, at.after - at.first), '0000001200000001' || v_hex) > 0
      ) THEN RETURN '{}'; END IF;
    END LOOP;
  END IF;
  -- The signer is credited only with their own money: the account the ledger named must be theirs.
  IF p_member IS NOT NULL THEN
    SELECT COALESCE(u.smart_account = v_move->>'party', false) INTO v_own FROM users u WHERE u.id = p_member;
  END IF;
  RETURN jsonb_build_object('amounts', v_legs, 'moved', v_move->>'move')
    || CASE WHEN v_own THEN jsonb_build_object('ownMoney', true) ELSE '{}'::jsonb END;
EXCEPTION WHEN OTHERS THEN
  RETURN '{}';
END $$;

CREATE OR REPLACE FUNCTION emit_tx_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_finality text; v_action text; v_member uuid; v_amounts jsonb := '{}'; v_operation text;
BEGIN
  IF NEW.group_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.state = NEW.state) THEN RETURN NEW; END IF;
  v_finality := CASE WHEN NEW.state IN ('CONFIRMED','RECONCILED') THEN 'CONFIRMED' WHEN NEW.state IN ('REJECTED','FAILED') THEN 'FAILED'
    WHEN NEW.state = 'UNKNOWN' THEN 'UNKNOWN' ELSE 'PENDING' END;
  -- Action keys: sponsor:<user>:<operation id or activate-...>, redeem:<vault>:<request>:<step[-hash]>:<attempt>,
  -- asset-withdrawal:<vault>:<member>:<request>:<step>:<attempt>.
  IF NEW.kind = 'SPONSORED' AND split_part(NEW.action_key, ':', 3) LIKE 'activate-%' THEN
    v_action := 'MANDATE_ACTIVATE';
  ELSIF NEW.kind = 'SPONSORED' THEN
    v_operation := split_part(NEW.action_key, ':', 3);
    -- Cast only what has the shape of an ID, so that the lookup goes by the primary key and cannot fail.
    IF v_operation ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT o.kind, o.user_id INTO v_action, v_member FROM operations o
        WHERE o.id = v_operation::uuid AND o.user_id::text = split_part(NEW.action_key, ':', 2);
    END IF;
  ELSIF NEW.kind = 'REDEMPTION' THEN
    v_action := 'REDEMPTION_' || upper(split_part(split_part(NEW.action_key, ':', CASE WHEN NEW.action_key LIKE 'asset-withdrawal:%' THEN 5 ELSE 4 END), '-', 1));
  ELSE
    v_action := NEW.kind;
  END IF;
  IF v_finality = 'CONFIRMED' THEN
    v_amounts := tx_state_amounts(NEW.group_id, v_member, NEW.effect);
  END IF;
  PERFORM append_system_event(NEW.group_id, 'TX_STATE', jsonb_build_object(
    'executionId', NEW.id, 'transaction', NEW.tx_hash, 'txHash', NEW.tx_hash, 'state', NEW.state, 'finality', v_finality,
    'ledger', CASE WHEN v_finality = 'CONFIRMED' AND jsonb_typeof(NEW.effect->'ledger') = 'number' THEN NEW.effect->'ledger' ELSE 'null'::jsonb END,
    'action', v_action,
    -- Only these codes are written after the ledger showed that the envelope can no longer take effect and did not.
    'expired', NEW.state = 'FAILED' AND COALESCE(NEW.denial_code IN ('EXPIRED_NOT_INCLUDED','EXPIRED_UNSENT','EXPIRED_NONCE_UNUSED'), false))
    || CASE WHEN v_member IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('memberId', v_member) END
    || v_amounts, NULL);
  RETURN NEW;
END $$;
