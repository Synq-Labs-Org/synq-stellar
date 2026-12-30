-- When a private member's call was found settled, so that the exit check knows a deposit is newer than its last
-- rehearsal. Sync knows whose call this is, and the ledger shows the deposit and its time anyway.
DO $$ BEGIN
  IF to_regclass('private_operations') IS NULL THEN RETURN; END IF;
  ALTER TABLE private_operations ADD COLUMN settled_at timestamptz;
END $$;
