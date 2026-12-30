-- The passkey a session was opened with, so that signing asks for the one the member has with them. Null for every other
-- way of signing in and for sessions made before this. Nothing is rewritten or read through: the column starts empty,
-- and both rules are added without checking rows that cannot break them.
ALTER TABLE sessions ADD COLUMN credential_id text;
ALTER TABLE sessions ADD CONSTRAINT sessions_credential FOREIGN KEY (credential_id) REFERENCES credentials NOT VALID;
ALTER TABLE sessions ADD CONSTRAINT sessions_credential_by_passkey CHECK (credential_id IS NULL OR method = 'PASSKEY') NOT VALID;
