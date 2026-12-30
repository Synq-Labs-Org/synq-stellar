-- What the maker of a group intends it to hold: it chooses the colour every member sees. It is not authority over money;
-- what a group holds is decided only when its contracts are set up. Older groups have none.
SET LOCAL lock_timeout = '5s';
ALTER TABLE groups ADD COLUMN intended_holds text CHECK (intended_holds IN ('USDC_ONLY','XLM_ONLY','MIXED'));
