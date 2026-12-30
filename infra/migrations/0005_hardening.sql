-- What the kernel was given when it allowed a plan, so the execution worker can evaluate it again before signing.
ALTER TABLE plans ADD COLUMN inputs jsonb;

-- Passkey registrations per client address and UTC day. The address is kept only as a hash and only briefly.
CREATE TABLE registration_usage (
  ip_hash hash32 NOT NULL,
  day date NOT NULL,
  registrations int NOT NULL CHECK (registrations >= 0),
  PRIMARY KEY (ip_hash, day)
);
