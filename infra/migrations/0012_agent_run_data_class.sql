-- The class of the data a run read (its chain client and market reader). NULL for runs made before this was recorded.
ALTER TABLE agent_runs ADD COLUMN data_class text CHECK (data_class IN ('LOCAL_UNIT','LOCAL_UPSTREAM','TESTNET_READ'));
