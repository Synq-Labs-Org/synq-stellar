-- Groups that hold USDC, XLM or both (docs/ASSET_VAULT.md). Existing groups and their contracts are not touched: an
-- asset group never sets groups.mandate, authority or vault, so nothing written for the USDC vault can reach it.

CREATE TABLE asset_groups (
  group_id uuid PRIMARY KEY REFERENCES groups,
  mode text NOT NULL CHECK (mode IN ('USDC_ONLY','XLM_ONLY','MIXED')),
  base_asset text NOT NULL CHECK (base_asset IN ('USDC','XLM')),
  -- What the contracts at these addresses are: calls are chosen by this and the code hashes, never guessed.
  interface_version integer NOT NULL CHECK (interface_version = 1),
  registry_version integer NOT NULL CHECK (registry_version > 0),
  usdc text NOT NULL,
  xlm text NOT NULL,
  founders text[] NOT NULL CHECK (cardinality(founders) BETWEEN 1 AND 16),
  priced_allowed boolean NOT NULL,
  mandate text NOT NULL UNIQUE,
  authority text NOT NULL UNIQUE,
  vault text NOT NULL UNIQUE,
  mandate_wasm hash32 NOT NULL,
  authority_wasm hash32 NOT NULL,
  vault_wasm hash32 NOT NULL,
  -- Set once all three were read back with the recorded code and name each other.
  ready_at timestamptz,
  created_by uuid NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (base_asset = CASE mode WHEN 'XLM_ONLY' THEN 'XLM' ELSE 'USDC' END),
  CHECK (NOT priced_allowed OR mode = 'MIXED'),
  UNIQUE (group_id, vault)
);

-- What was recorded is what the group is for the life of the vault.
CREATE FUNCTION asset_groups_fixed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'asset_groups rows are permanent'; END IF;
  IF to_jsonb(NEW) - 'ready_at' IS DISTINCT FROM to_jsonb(OLD) - 'ready_at' OR (OLD.ready_at IS NOT NULL AND NEW.ready_at IS DISTINCT FROM OLD.ready_at) THEN
    RAISE EXCEPTION 'asset_groups rows cannot change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_groups_fixed BEFORE UPDATE OR DELETE ON asset_groups FOR EACH ROW EXECUTE FUNCTION asset_groups_fixed();

-- A group has one kind of vault. The group row lock makes two concurrent creations take turns.
CREATE FUNCTION one_vault_kind() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  PERFORM 1 FROM groups WHERE id = NEW.group_id FOR UPDATE;
  IF (TG_TABLE_NAME = 'asset_groups' AND EXISTS (SELECT 1 FROM group_contracts WHERE group_id = NEW.group_id))
     OR (TG_TABLE_NAME = 'group_contracts' AND EXISTS (SELECT 1 FROM asset_groups WHERE group_id = NEW.group_id)) THEN
    RAISE EXCEPTION 'group already has a vault of the other kind';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_groups_one_kind BEFORE INSERT ON asset_groups FOR EACH ROW EXECUTE FUNCTION one_vault_kind();
CREATE TRIGGER group_contracts_one_kind BEFORE INSERT ON group_contracts FOR EACH ROW EXECUTE FUNCTION one_vault_kind();

-- Every version proposed through this server: the exact bytes whose hash the members sign, and the written text whose
-- hash those bytes carry. The mandate contract is authoritative.
CREATE TABLE asset_terms (
  group_id uuid NOT NULL REFERENCES asset_groups,
  hash hash32 NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  params_xdr text NOT NULL CHECK (params_xdr ~ '^[0-9a-f]+$'),
  terms_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, hash)
);

-- Read model of queued withdrawals. The vault is authoritative: nothing here locks shares, holds cash or moves funds.
CREATE TABLE asset_withdrawals (
  group_id uuid NOT NULL,
  vault text NOT NULL,
  member text NOT NULL,
  request_id hash32 NOT NULL,
  user_id uuid NOT NULL REFERENCES users,
  shares atoms NOT NULL,
  min_usdc atoms NOT NULL,
  min_xlm atoms NOT NULL,
  deadline bigint NOT NULL,
  operation_id uuid NOT NULL,
  cancel_operation_id uuid,
  state text NOT NULL DEFAULT 'PREPARED' CHECK (state IN ('PREPARED','OPEN','PAID','CANCELLED','DROPPED','CLOSED')),
  reason text,
  estimate_usdc atoms,
  estimate_xlm atoms,
  set_aside_usdc atoms,
  set_aside_xlm atoms,
  paid_usdc atoms,
  paid_xlm atoms,
  closing_tx hash32,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (vault, member, request_id),
  FOREIGN KEY (group_id, vault) REFERENCES asset_groups (group_id, vault)
);
CREATE INDEX asset_withdrawals_group ON asset_withdrawals (group_id, updated_at DESC);
