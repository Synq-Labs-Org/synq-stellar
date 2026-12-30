-- Signed transaction bytes are kept only while something may still read them, and are encrypted from here on.
-- Settled rows are cleared now. SQL holds no key: unresolved rows are encrypted by the first sending process to start,
-- and are readable as they are until then.
UPDATE executions SET signed_xdr = NULL
 WHERE signed_xdr IS NOT NULL
   AND (state IN ('REJECTED','FAILED','RECONCILED')
        OR (state = 'CONFIRMED' AND (kind <> 'AGENT_EXECUTE' OR (denial_code IS NOT NULL AND denial_code <> 'CONFIRMED_BY_NONCE'))));
