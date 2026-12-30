-- An email when a passkey is added or removed. The same outbox, with four more templates it may hold.
ALTER TABLE email_outbox DROP CONSTRAINT email_outbox_template_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_template_check CHECK (template IN
  ('CODE','METHOD_ADDED','METHOD_REMOVED','EMAIL_CHANGED','PASSKEY_FIRST','PASSKEY_ADDED','PASSKEY_THIRD','PASSKEY_REMOVED'));

-- The newest ledger each passkey was seen at, so that an answer from behind it is not taken for a change.
ALTER TABLE credentials ADD COLUMN seen_ledger bigint;
