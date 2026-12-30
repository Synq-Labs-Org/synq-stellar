-- A member may be known to one group by an address of its own: a plain key account, not their usual one. Sync and the
-- group know whose it is. NULL is the usual account. What depends on tables an older copy lacks is skipped there.

ALTER TABLE memberships ADD COLUMN member_address text CHECK (member_address ~ '^G[A-Z2-7]{55}$');
ALTER TABLE memberships ADD COLUMN member_address_at timestamptz;
ALTER TABLE memberships ADD CONSTRAINT memberships_member_address_set CHECK ((member_address IS NULL) = (member_address_at IS NULL));
CREATE UNIQUE INDEX memberships_member_address ON memberships (member_address) WHERE member_address IS NOT NULL;

DO $$ BEGIN
  IF to_regclass('step_ups') IS NOT NULL THEN
    ALTER TABLE step_ups DROP CONSTRAINT step_ups_action_check;
    ALTER TABLE step_ups ADD CONSTRAINT step_ups_action_check CHECK (action IN ('LINK_EMAIL', 'CHANGE_EMAIL', 'LINK_WALLET',
      'REMOVE_METHOD', 'FIRST_PASSKEY', 'BUSINESS_ROLES', 'BUSINESS_RECEIVING', 'CLOSE_ACCOUNT', 'PRIVATE_MEMBER'));
  END IF;
END $$;

DO $$ BEGIN
  IF to_regclass('asset_groups') IS NULL OR to_regclass('group_contracts') IS NULL THEN RETURN; END IF;

  -- Only a group that holds XLM and nothing else may have such a member. The group row lock makes this and a new vault
  -- take turns.
  CREATE FUNCTION private_member_allowed() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
    IF NEW.member_address IS NOT DISTINCT FROM OLD.member_address THEN RETURN NEW; END IF;
    PERFORM 1 FROM groups WHERE id = NEW.group_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM group_contracts WHERE group_id = NEW.group_id)
       OR EXISTS (SELECT 1 FROM groups WHERE id = NEW.group_id AND vault IS NOT NULL)
       OR EXISTS (SELECT 1 FROM asset_groups WHERE group_id = NEW.group_id AND mode <> 'XLM_ONLY') THEN
      RAISE EXCEPTION 'this group cannot have a private member';
    END IF;
    RETURN NEW;
  END $f$;
  CREATE TRIGGER memberships_private_member BEFORE UPDATE ON memberships FOR EACH ROW EXECUTE FUNCTION private_member_allowed();

  CREATE FUNCTION vault_takes_private_members() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
    PERFORM 1 FROM groups WHERE id = NEW.group_id FOR UPDATE;
    IF (TG_TABLE_NAME = 'group_contracts' OR to_jsonb(NEW)->>'mode' <> 'XLM_ONLY')
       AND EXISTS (SELECT 1 FROM memberships WHERE group_id = NEW.group_id AND member_address IS NOT NULL) THEN
      RAISE EXCEPTION 'a private member is in this group';
    END IF;
    RETURN NEW;
  END $f$;
  CREATE TRIGGER asset_groups_private_member BEFORE INSERT ON asset_groups FOR EACH ROW EXECUTE FUNCTION vault_takes_private_members();
  CREATE TRIGGER group_contracts_private_member BEFORE INSERT ON group_contracts FOR EACH ROW EXECUTE FUNCTION vault_takes_private_members();

  -- A call prepared for a private member: built here, signed by their one-time key, sent by the private relayer.
  CREATE TABLE private_operations (
    id         uuid PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users,
    group_id   uuid NOT NULL REFERENCES asset_groups,
    kind       text NOT NULL,
    address    text NOT NULL,
    -- The contract, function, arguments and transfers as the server built them. Nothing here comes from the client.
    call       jsonb NOT NULL,
    discards   text,
    expires_at timestamptz NOT NULL,
    state      text NOT NULL DEFAULT 'PREPARED' CHECK (state IN ('PREPARED', 'PENDING', 'CONFIRMED', 'FAILED', 'UNKNOWN')),
    tx_hash    hash32,
    CHECK ((state = 'PREPARED') = (tx_hash IS NULL))
  );
  CREATE INDEX private_operations_member ON private_operations (user_id, group_id);
END $$;
