-- A member has one account address. Money may be sent to the address shown before the account exists, so no other
-- address may be recorded for that member afterwards. Accounts recorded before this stay as they are.
CREATE FUNCTION users_one_address() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM payment_new_accounts WHERE user_id = NEW.id AND address <> NEW.smart_account) THEN
    RAISE EXCEPTION 'account address differs from the one shown to this member' USING ERRCODE = 'check_violation', CONSTRAINT = 'users_one_address';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER users_one_address BEFORE UPDATE OF smart_account ON users FOR EACH ROW
  WHEN (NEW.smart_account IS NOT NULL AND NEW.smart_account IS DISTINCT FROM OLD.smart_account)
  EXECUTE FUNCTION users_one_address();
