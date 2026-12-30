//! TESTNET ONLY. The price source of Sync's own test lending pool: it passes on the prices of one Reflector test
//! feed, under the asset addresses the pool asks about, at 7 decimals. It has no admin, no upgrade and no way to
//! set a price; what it reads from and which coins it answers for are fixed when it is made. A price that is old,
//! from the future or not above zero is not passed on, and the pool then refuses to lend against it.
//!
//! The feed itself is Reflector's and can be changed by whoever runs it. Nothing here makes test prices safe for
//! real money.
#![no_std]

use soroban_sdk::{contract, contractclient, contractimpl, contracttype, Address, Env, Symbol, Vec};

/// Seconds after which a price is too old. The feed writes every 5 minutes.
pub const MAX_AGE_SECS: u64 = 900;
/// What the pool is told.
pub const DECIMALS: u32 = 7;

/// SEP-40, as the Blend pool and Reflector declare it.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "FeedClient")]
pub trait Feed {
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Feed,
    /// What one feed price is divided by to have 7 decimals.
    Scale,
    Coin(Address),
}

#[contract]
pub struct TestOracle;

#[contractimpl]
impl TestOracle {
    /// `coins` pairs each token the pool lends with the feed's symbol for it.
    pub fn __constructor(env: Env, feed: Address, coins: Vec<(Address, Symbol)>) {
        let decimals = FeedClient::new(&env, &feed).decimals();
        // A feed with fewer decimals, or with absurdly many, is not the one this was written for.
        assert!((DECIMALS..=DECIMALS + 18).contains(&decimals) && !coins.is_empty());
        let store = env.storage().instance();
        store.set(&Key::Feed, &feed);
        store.set(&Key::Scale, &10i128.pow(decimals - DECIMALS));
        for (token, symbol) in coins.iter() {
            assert!(!store.has(&Key::Coin(token.clone())));
            store.set(&Key::Coin(token), &symbol);
        }
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    /// Nothing for a coin this was not made for, or without a price fresh enough.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(token) = asset else {
            return None;
        };
        let store = env.storage().instance();
        let symbol: Symbol = store.get(&Key::Coin(token))?;
        // Every reading keeps this contract and its settings from being archived.
        store.extend_ttl(17_280 * 30, 17_280 * 90);
        let feed: Address = store.get(&Key::Feed)?;
        let found = FeedClient::new(&env, &feed).lastprice(&Asset::Other(symbol))?;
        let now = env.ledger().timestamp();
        if found.timestamp > now || now - found.timestamp > MAX_AGE_SECS {
            return None;
        }
        let price = found.price / store.get::<_, i128>(&Key::Scale)?;
        (price > 0).then_some(PriceData {
            price,
            timestamp: found.timestamp,
        })
    }
}

#[cfg(test)]
mod test;
