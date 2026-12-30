-- Market records: real-market coin readings (network MAIN) and our testnet lending pool readings (network TEST).
-- Kept strictly separate by table and by network CHECK constraints. Unknown values are NULL, never 0.
--
-- The watcher writes through `sync_watcher`, created NOLOGIN with no password and no rights beyond these tables
-- (plus `watcher_beat` for its own `marketFacts` row in `worker_passes`). Migrations run as a superuser.

CREATE TABLE coin_prices (
  id         bigserial PRIMARY KEY,
  coin_id    text NOT NULL CHECK (length(coin_id) BETWEEN 1 AND 128),
  network    text NOT NULL CHECK (network = 'MAIN'),
  source     text NOT NULL CHECK (length(source) BETWEEN 1 AND 64),
  value      numeric(39,0) CHECK (value > 0),
  decimals   int NOT NULL CHECK (decimals BETWEEN 0 AND 38),
  source_at  timestamptz NOT NULL,
  ledger     bigint CHECK (ledger > 0),
  read_at    timestamptz NOT NULL DEFAULT now(),
  rpc        text NOT NULL CHECK (length(rpc) BETWEEN 1 AND 128),
  state      text NOT NULL DEFAULT 'OK' CHECK (state IN ('OK', 'DISAGREE', 'INVALID')),
  raw_hash   text CHECK (raw_hash ~ '^[0-9a-f]{64}$'),
  -- On a `joined` row: the feed whose own figure it is. Never an average.
  led_by     text CHECK (led_by IN ('reflector', 'redstone', 'chainlink')),
  CHECK (state <> 'OK' OR (value IS NOT NULL AND ledger IS NOT NULL AND raw_hash IS NOT NULL)),
  UNIQUE (coin_id, network, source, source_at)
);
CREATE INDEX coin_prices_lookup ON coin_prices (coin_id, network, source_at DESC);
CREATE INDEX coin_prices_read_at ON coin_prices (read_at);

-- Daily closes (and volume-weighted day price) from Stellar's own exchange. Never highs or lows.
-- Append-only: a correction is a new row with a higher revision and a reason.
CREATE TABLE coin_days (
  coin_id        text NOT NULL CHECK (length(coin_id) BETWEEN 1 AND 128),
  network        text NOT NULL CHECK (network = 'MAIN'),
  day            date NOT NULL,
  source         text NOT NULL CHECK (length(source) BETWEEN 1 AND 64),
  revision       int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  close          numeric(39,0) CHECK (close > 0),
  close_r_n      numeric(39,0) CHECK (close_r_n > 0),
  close_r_d      numeric(39,0) CHECK (close_r_d > 0),
  decimals       int NOT NULL DEFAULT 7 CHECK (decimals BETWEEN 0 AND 38),
  day_price      numeric(39,0) CHECK (day_price > 0),
  volume         numeric(39,0) CHECK (volume >= 0),
  counter_volume numeric(39,0) CHECK (counter_volume >= 0),
  trades         bigint CHECK (trades >= 0),
  source_count   int NOT NULL DEFAULT 1 CHECK (source_count >= 0),
  state          text NOT NULL CHECK (state IN ('OK', 'DISPUTED', 'MISSING')),
  reason         text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
  read_at        timestamptz NOT NULL DEFAULT now(),
  raw_hash       text NOT NULL CHECK (raw_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (coin_id, network, day, source, revision),
  -- Look-backs use the day's volume-weighted price; the close is the check. A usable day has both.
  CHECK (state <> 'OK' OR (close IS NOT NULL AND day_price IS NOT NULL)),
  CHECK (state <> 'MISSING' OR (close IS NULL AND close_r_n IS NULL AND close_r_d IS NULL AND day_price IS NULL)),
  CHECK ((close_r_n IS NULL) = (close_r_d IS NULL)),
  CHECK (revision = 1 OR reason IS NOT NULL)
);
CREATE INDEX coin_days_lookup ON coin_days (coin_id, network, day DESC, revision DESC);

CREATE FUNCTION coin_days_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'coin_days rows cannot be changed or deleted; insert a new revision instead';
END $$;
CREATE TRIGGER coin_days_no_update BEFORE UPDATE ON coin_days FOR EACH ROW EXECUTE FUNCTION coin_days_immutable();
CREATE TRIGGER coin_days_no_delete BEFORE DELETE ON coin_days FOR EACH ROW EXECUTE FUNCTION coin_days_immutable();

-- Non-price coin and network readings (issuer flags, supply, holders, stellar.toml match, fees, status).
-- Never stores untrusted text from stellar.toml or token name().
CREATE TABLE coin_reads (
  id        bigserial PRIMARY KEY,
  coin_id   text NOT NULL CHECK (length(coin_id) BETWEEN 1 AND 128),
  network   text NOT NULL CHECK (network = 'MAIN'),
  kind      text NOT NULL CHECK (kind IN ('ISSUER_FLAGS', 'SUPPLY', 'CIRCULATING_SUPPLY', 'HOLDERS', 'STELLAR_TOML', 'NETWORK_FEE', 'NETWORK_STATUS', 'DEPTH')),
  source    text NOT NULL CHECK (length(source) BETWEEN 1 AND 64),
  value     numeric(39,0),
  decimals  int CHECK (decimals BETWEEN 0 AND 38),
  detail    jsonb,
  source_at timestamptz,
  ledger    bigint CHECK (ledger > 0),
  read_at   timestamptz NOT NULL DEFAULT now(),
  state     text NOT NULL CHECK (state IN ('OK', 'UNVERIFIED', 'MISMATCH', 'MISSING', 'INVALID')),
  raw_hash  text NOT NULL CHECK (raw_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX coin_reads_lookup ON coin_reads (coin_id, kind, read_at DESC);

-- Market mood from Alternative.me: whole number 0-100 and day only. Their classification words are never stored.
CREATE TABLE mood_days (
  day      date PRIMARY KEY,
  value    int NOT NULL CHECK (value BETWEEN 0 AND 100),
  source   text NOT NULL CHECK (source = 'alternative.me'),
  read_at  timestamptz NOT NULL DEFAULT now(),
  raw_hash text NOT NULL CHECK (raw_hash ~ '^[0-9a-f]{64}$')
);

-- Raw per-minute readings of reviewed testnet lending pools. Retained 14 days.
-- A series belongs to one (network, pool, code_hash, coin, first_ledger); a testnet reset starts a new series.
CREATE TABLE pool_snapshots (
  id                bigserial PRIMARY KEY,
  network           text NOT NULL CHECK (network = 'TEST'),
  pool              text NOT NULL CHECK (pool ~ '^C[A-Z2-7]{55}$'),
  code_hash         text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  coin              text NOT NULL CHECK (coin ~ '^C[A-Z2-7]{55}$'),
  first_ledger      bigint NOT NULL CHECK (first_ledger > 0),
  ledger            bigint NOT NULL CHECK (ledger > 0),
  observed_at       timestamptz NOT NULL,
  read_at           timestamptz NOT NULL DEFAULT now(),
  status            int CHECK (status BETWEEN 0 AND 6),
  enabled           boolean,
  b_rate            numeric(39,0) CHECK (b_rate > 0),
  d_rate            numeric(39,0) CHECK (d_rate > 0),
  b_supply          numeric(39,0) CHECK (b_supply >= 0),
  d_supply          numeric(39,0) CHECK (d_supply >= 0),
  ir_mod            numeric(39,0) CHECK (ir_mod >= 0),
  util_bps          int CHECK (util_bps BETWEEN 0 AND 10000),
  -- Yearly supply rate, a fraction at 7 decimals. Test pools pay less than a hundredth of a percent.
  apr_7             numeric(39,0) CHECK (apr_7 >= 0),
  free_atoms        numeric(39,0) CHECK (free_atoms >= 0),
  cash_atoms        numeric(39,0) CHECK (cash_atoms >= 0),
  backstop_tokens   numeric(39,0) CHECK (backstop_tokens >= 0),
  backstop_blnd     numeric(39,0) CHECK (backstop_blnd >= 0),
  backstop_usdc     numeric(39,0) CHECK (backstop_usdc >= 0),
  backstop_q4w_pct  numeric(39,0) CHECK (backstop_q4w_pct >= 0),
  backstop_ok       boolean,
  bad_debt_atoms    numeric(39,0) CHECK (bad_debt_atoms >= 0),
  raw_hash          text NOT NULL CHECK (raw_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (network, pool, code_hash, coin, first_ledger, ledger)
);
CREATE INDEX pool_snapshots_lookup ON pool_snapshots (network, pool, code_hash, coin, observed_at DESC);
CREATE INDEX pool_snapshots_retention ON pool_snapshots (observed_at);
-- One reading a minute, however many copies of the collector run.
CREATE UNIQUE INDEX pool_snapshots_minute ON pool_snapshots
  (network, pool, code_hash, coin, first_ledger, (date_trunc('minute', observed_at AT TIME ZONE 'UTC')));

-- Daily roll-up of reviewed testnet lending pools. Kept for good.
CREATE TABLE pool_daily (
  network             text NOT NULL CHECK (network = 'TEST'),
  pool                text NOT NULL CHECK (pool ~ '^C[A-Z2-7]{55}$'),
  code_hash           text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  coin                text NOT NULL CHECK (coin ~ '^C[A-Z2-7]{55}$'),
  first_ledger        bigint NOT NULL CHECK (first_ledger > 0),
  day                 date NOT NULL,
  index_12            numeric(39,0) CHECK (index_12 > 0),
  d_rate_12           numeric(39,0) CHECK (d_rate_12 > 0),
  b_supply            numeric(39,0) CHECK (b_supply >= 0),
  d_supply            numeric(39,0) CHECK (d_supply >= 0),
  rate_low_7          numeric(39,0) CHECK (rate_low_7 >= 0),
  rate_mid_7          numeric(39,0) CHECK (rate_mid_7 >= 0),
  rate_high_7         numeric(39,0) CHECK (rate_high_7 >= 0),
  fill_mid_bps        int CHECK (fill_mid_bps BETWEEN 0 AND 10000),
  fill_high_bps       int CHECK (fill_high_bps BETWEEN 0 AND 10000),
  minutes_nearly_full int NOT NULL DEFAULT 0 CHECK (minutes_nearly_full >= 0),
  readings            int NOT NULL CHECK (readings >= 0),
  PRIMARY KEY (network, pool, code_hash, coin, first_ledger, day)
);

-- Per-source sign of life: updated ONLY after a good reading of that specific source.
-- A loop whose every read fails will not refresh this row.
CREATE TABLE market_source_health (
  source            text PRIMARY KEY CHECK (source IN ('reflector', 'redstone', 'chainlink', 'horizon', 'mood', 'pool')),
  last_good_at      timestamptz NOT NULL,
  stale_after_secs  int NOT NULL CHECK (stale_after_secs > 0)
);

-- Operator switches to turn off the whole collector or one source without a new build. No row means on. From a
-- superuser's psql, for example:
--   INSERT INTO market_switches (scope, is_on, reason) VALUES ('chainlink', false, 'why')
--   ON CONFLICT (scope) DO UPDATE SET is_on = EXCLUDED.is_on, reason = EXCLUDED.reason, changed_at = now();
-- The collector reads them before every round. sync_watcher has SELECT only and cannot change these rows.
CREATE TABLE market_switches (
  scope      text PRIMARY KEY CHECK (scope IN
    ('ALL', 'reflector', 'redstone', 'chainlink', 'horizon', 'mood', 'pool', 'status', 'supply', 'toml')),
  is_on      boolean NOT NULL DEFAULT true,
  reason     text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- The watcher's database login: NOLOGIN by default, no superuser, may write only these market tables
-- and record its own `marketFacts` heartbeat via `watcher_beat`.
DO $roles$
BEGIN
  BEGIN
    CREATE ROLE sync_watcher NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  BEGIN
    CREATE ROLE sync_watcher_beat NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname IN ('sync_watcher', 'sync_watcher_beat')
       AND (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
            OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))) THEN
    RAISE EXCEPTION 'sync_watcher or sync_watcher_beat already exists with more rights than it may have';
  END IF;
END $roles$;

CREATE FUNCTION watcher_beat(p_stale_after_secs int) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO worker_passes (service, finished_at, stale_after_secs)
  VALUES ('marketFacts', now(), least(3600, greatest(180, p_stale_after_secs)))
  ON CONFLICT (service) DO UPDATE SET finished_at = now(), stale_after_secs = EXCLUDED.stale_after_secs;
$$;

GRANT USAGE ON SCHEMA public TO sync_watcher, sync_watcher_beat;
GRANT SELECT, INSERT, UPDATE ON worker_passes TO sync_watcher_beat;
ALTER FUNCTION watcher_beat(int) OWNER TO sync_watcher_beat;
REVOKE EXECUTE ON FUNCTION watcher_beat(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION watcher_beat(int) TO sync_watcher;

GRANT SELECT, INSERT ON coin_prices, coin_reads, mood_days, pool_snapshots TO sync_watcher;
GRANT DELETE ON pool_snapshots TO sync_watcher;
GRANT SELECT, INSERT ON coin_days TO sync_watcher;
GRANT SELECT, INSERT, UPDATE ON pool_daily, market_source_health TO sync_watcher;
GRANT SELECT ON market_switches TO sync_watcher;
GRANT USAGE, SELECT ON SEQUENCE coin_prices_id_seq, coin_reads_id_seq, pool_snapshots_id_seq TO sync_watcher;
