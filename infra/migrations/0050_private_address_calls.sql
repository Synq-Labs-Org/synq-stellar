-- The relayer also sends a one-time address's own calls: into the pool or lending, and its closing. ADDRESS_EXIT rows are
-- money or reserve coming home, which may use the part of the day's budget kept for ways out. No member is named.
ALTER TABLE private_sends DROP CONSTRAINT private_sends_kind_check;
ALTER TABLE private_sends ADD CONSTRAINT private_sends_kind_check
  CHECK (kind IN ('TRANSACT', 'OPEN_EXIT', 'SWAP', 'ADDRESS', 'ADDRESS_CALL', 'ADDRESS_EXIT', 'MEMBER', 'MEMBER_EXIT'));
