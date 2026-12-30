//! The XLM price in USDC a mixed group may use (`docs/ASSET_VAULT.md` 5.1): both sources at once,
//! close to each other, the band between them widened by a haircut. Never an average, never one alone.

use asset_common::{OracleConfig, PriceTerms, BPS};
use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env, Executable, Symbol, I256};

use crate::{fail, Error};

const MAX_FUTURE_SKEW: u64 = 60;
const MAX_RAW_PRICE: i128 = 1_000_000_000_000_000_000_000_000_000_000;
const CHAINLINK_DECIMALS: u32 = 18;
const BOUND_SCALE: i128 = 10_000_000;

#[contracttype]
#[derive(Clone)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

#[contractclient(name = "ChainlinkClient")]
pub trait Chainlink {
    fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round;
}

/// USDC atoms per XLM atom, as two fractions.
#[contracttype]
#[derive(Clone)]
pub struct Band {
    pub lo_num: i128,
    pub lo_den: i128,
    pub hi_num: i128,
    pub hi_den: i128,
}

fn fresh(env: &Env, price: i128, timestamp: u64, max_age: u64) -> i128 {
    let now = env.ledger().timestamp();
    if price <= 0 || price > MAX_RAW_PRICE || timestamp > now.saturating_add(MAX_FUTURE_SKEW) {
        fail(env, Error::PriceInvalid);
    }
    if now.saturating_sub(timestamp) > max_age {
        fail(env, Error::PriceStale);
    }
    price
}

fn reflector(env: &Env, at: &Address, symbol: &str, max_age: u64) -> i128 {
    let asset = Asset::Other(Symbol::new(env, symbol));
    match ReflectorClient::new(env, at).try_lastprice(&asset) {
        Ok(Ok(Some(d))) => fresh(env, d.price, d.timestamp, max_age),
        _ => fail(env, Error::PriceMissing),
    }
}

fn chainlink(env: &Env, at: &Address, feed: &BytesN<32>, max_age: u64) -> i128 {
    let round = match ChainlinkClient::new(env, at).try_latest_round(feed, &CHAINLINK_DECIMALS) {
        Ok(Ok(r)) => r,
        _ => fail(env, Error::PriceMissing),
    };
    let answer = round
        .answer
        .to_i128()
        .unwrap_or_else(|| fail(env, Error::PriceInvalid));
    fresh(env, answer, round.timestamp, max_age)
}

pub fn band(env: &Env, o: &OracleConfig, t: &PriceTerms) -> Band {
    if o.reflector.executable() != Some(Executable::Wasm(o.reflector_hash.clone()))
        || o.chainlink.executable() != Some(Executable::Wasm(o.chainlink_hash.clone()))
    {
        fail(env, Error::OracleCodeMismatch);
    }
    let a = (
        reflector(env, &o.reflector, "XLM", t.reflector_max_age),
        reflector(env, &o.reflector, "USDC", t.reflector_max_age),
    );
    let b = (
        chainlink(env, &o.chainlink, &o.feed_xlm, t.xlm_max_age),
        chainlink(env, &o.chainlink, &o.feed_usdc, t.usdc_max_age),
    );
    let wide = |x: i128, y: i128| I256::from_i128(env, x).mul(&I256::from_i128(env, y));
    let a_low = wide(a.0, b.1) <= wide(b.0, a.1);
    let (low, high) = if a_low { (a, b) } else { (b, a) };
    // (high - low) / low <= max divergence
    let spread = wide(high.0, low.1).sub(&wide(low.0, high.1));
    if spread.mul(&I256::from_i128(env, BPS))
        > wide(low.0, high.1).mul(&I256::from_i128(env, t.max_divergence_bps as i128))
    {
        fail(env, Error::PriceDivergence);
    }
    let bound = I256::from_i128(env, BOUND_SCALE);
    if I256::from_i128(env, low.0).mul(&bound) < wide(t.min_rate, low.1)
        || I256::from_i128(env, high.0).mul(&bound) > wide(t.max_rate, high.1)
    {
        fail(env, Error::PriceOutOfBounds);
    }
    let cut = t.haircut_bps as i128;
    let times = |x: i128, y: i128| {
        x.checked_mul(y)
            .unwrap_or_else(|| fail(env, Error::Overflow))
    };
    Band {
        lo_num: times(low.0, BPS - cut),
        lo_den: times(low.1, BPS),
        hi_num: times(high.0, BPS + cut),
        hi_den: times(high.1, BPS),
    }
}

#[contractclient(name = "DecimalsClient")]
pub trait Decimals {
    fn decimals(env: Env) -> u32;
}

#[contractclient(name = "FeedDecimalsClient")]
pub trait FeedDecimals {
    fn decimals(env: Env, data_id: BytesN<32>) -> u32;
}

/// Reflector answers with 14 decimals, both Chainlink feeds with 18.
pub fn decimals_ok(env: &Env, o: &OracleConfig) -> bool {
    let feeds = FeedDecimalsClient::new(env, &o.chainlink);
    DecimalsClient::new(env, &o.reflector).decimals() == 14
        && feeds.decimals(&o.feed_xlm) == CHAINLINK_DECIMALS
        && feeds.decimals(&o.feed_usdc) == CHAINLINK_DECIMALS
}
