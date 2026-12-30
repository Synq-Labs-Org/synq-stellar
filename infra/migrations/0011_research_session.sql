-- Session terms and the confirmed deposit of a metered channel. Both are null for rows written before this file.
-- funded_ledger set means the deposit has left the purse account, so it must not also be held against its balance.
ALTER TABLE research_reservations
  ADD COLUMN session_terms jsonb,
  ADD COLUMN funded_ledger bigint CHECK (funded_ledger IS NULL OR mode = 'MPP_SESSION');
