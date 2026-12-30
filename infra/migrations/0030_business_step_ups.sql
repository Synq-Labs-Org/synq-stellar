-- Allow fresh passkey or wallet confirmations for changing a business's roles or receiving address.
-- Only widens the allowed actions; no existing row is rewritten.
SET LOCAL lock_timeout = '5s';

ALTER TABLE step_ups DROP CONSTRAINT step_ups_action_check;
ALTER TABLE step_ups ADD CONSTRAINT step_ups_action_check
  CHECK (action IN ('LINK_EMAIL','CHANGE_EMAIL','LINK_WALLET','REMOVE_METHOD','FIRST_PASSKEY','BUSINESS_ROLES','BUSINESS_RECEIVING'));
