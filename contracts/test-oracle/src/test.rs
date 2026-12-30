extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger as _},
    vec, Env,
};

#[contract]
struct FakeFeed;

#[contractimpl]
impl FakeFeed {
    pub fn set(env: Env, symbol: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&symbol, &PriceData { price, timestamp });
    }
    pub fn decimals(_env: Env) -> u32 {
        14
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Other(symbol) = asset else {
            return None;
        };
        env.storage().instance().get(&symbol)
    }
}

const NOW: u64 = 1_000_000;

fn setup() -> (Env, FakeFeedClient<'static>, TestOracleClient<'static>, Address) {
    let env = Env::default();
    env.ledger().set_timestamp(NOW);
    let feed = env.register(FakeFeed, ());
    let token = Address::generate(&env);
    let coins = vec![&env, (token.clone(), symbol_short!("XLM"))];
    let oracle = env.register(TestOracle, (feed.clone(), coins));
    (
        env.clone(),
        FakeFeedClient::new(&env, &feed),
        TestOracleClient::new(&env, &oracle),
        token,
    )
}

#[test]
fn passes_a_fresh_price_on_at_seven_decimals() {
    let (env, feed, oracle, token) = setup();
    feed.set(&symbol_short!("XLM"), &10_987_160_345_815, &(NOW - MAX_AGE_SECS));
    assert_eq!(oracle.decimals(), 7);
    assert_eq!(
        oracle.lastprice(&Asset::Stellar(token)),
        Some(PriceData {
            price: 1_098_716,
            timestamp: NOW - MAX_AGE_SECS
        })
    );
    assert_eq!(oracle.lastprice(&Asset::Stellar(Address::generate(&env))), None);
    assert_eq!(oracle.lastprice(&Asset::Other(symbol_short!("XLM"))), None);
}

#[test]
fn refuses_an_old_future_missing_or_empty_price() {
    let (_env, feed, oracle, token) = setup();
    let asked = Asset::Stellar(token);
    assert_eq!(oracle.lastprice(&asked), None);
    for (price, at) in [
        (10_000_000_000_000, NOW - MAX_AGE_SECS - 1),
        (10_000_000_000_000, NOW + 1),
        (0, NOW),
        (-5, NOW),
        // Less than one atom of a price.
        (9_999_999, NOW),
    ] {
        feed.set(&symbol_short!("XLM"), &price, &at);
        assert_eq!(oracle.lastprice(&asked), None, "{price} {at}");
    }
}
