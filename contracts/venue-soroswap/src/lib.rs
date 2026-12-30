//! Soroswap spot venue (`docs/architecture/VENUES.md`): base asset in, spot token out, and back.
//!
//! No admin, owner, upgrade or sweep. The venue holds nothing between calls and only pays the vault.
//! Prices come from two oracles (Reflector and Chainlink), never from pool reserves. Every swap carries a floor
//! derived from them, checked against the venue's own balance change, not against what the router reports.
//! A sandwich can therefore take at most `max_slippage_bps` plus the gap the two feeds are allowed to have.
#![no_std]

use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::token::TokenClient;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, vec, Address, BytesN, Env, Executable, IntoVal, Symbol, I256,
};
use sync_common::{bump_instance, mul_div_ceil, mul_div_floor, Venue, BPS};

/// A feed stamped further than this ahead of the ledger is refused.
pub const MAX_FUTURE_SKEW: u64 = 60;
/// `max_exit` reports no partial fill whose floor is below this many base atoms: under it, rounding alone decides.
pub const MIN_PARTIAL_FLOOR: i128 = 10_000;
/// Decimals requested from Chainlink.
pub const CHAINLINK_DECIMALS: u32 = 18;

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    BadConfig = 1,
    BadAmount = 2,
    /// A pinned external contract no longer runs the pinned wasm.
    CodeMismatch = 3,
    /// Router, factory and pair no longer agree with each other.
    RouteMismatch = 4,
    PriceMissing = 5,
    PriceInvalid = 6,
    PriceStale = 7,
    PriceDivergence = 8,
    /// The measured output is below the oracle floor.
    MinOut = 9,
    /// The swap did not consume exactly what was authorized, or a balance moved unexpectedly.
    BalanceMismatch = 10,
    /// Too small to carry a non-zero floor.
    Dust = 11,
    Overflow = 12,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub router: Address,
    pub router_hash: BytesN<32>,
    pub factory: Address,
    pub factory_hash: BytesN<32>,
    pub pair: Address,
    pub pair_hash: BytesN<32>,
    pub reflector: Address,
    pub reflector_hash: BytesN<32>,
    pub reflector_base: Symbol,
    pub reflector_receipt: Symbol,
    pub reflector_max_age: u64,
    pub chainlink: Address,
    pub chainlink_hash: BytesN<32>,
    pub chainlink_base: BytesN<32>,
    pub chainlink_receipt: BytesN<32>,
    pub chainlink_max_age: u64,
    pub max_divergence_bps: u32,
    pub max_slippage_bps: u32,
}

#[contracttype]
#[derive(Clone)]
struct State {
    vault: Address,
    base: Address,
    receipt: Address,
    base_decimals: u32,
    receipt_decimals: u32,
    cfg: Config,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    State,
}

// External interfaces (docs/preflight/oracles.md, soroswap/core@2adfed2e).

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

#[contractclient(name = "RouterClient")]
pub trait Router {
    fn get_factory(env: Env) -> Address;
    fn router_pair_for(env: Env, token_a: Address, token_b: Address) -> Address;
    fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        amount_out_min: i128,
        path: soroban_sdk::Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> soroban_sdk::Vec<i128>;
}

#[contractclient(name = "PairClient")]
pub trait Pair {
    fn token_0(env: Env) -> Address;
    fn get_reserves(env: Env) -> (i128, i128);
}

#[contractevent(topics = ["swap"])]
pub struct Swapped {
    pub token_in: Address,
    pub amount_in: i128,
    pub amount_out: i128,
    pub min_out: i128,
}

/// The receipt's price in base units, as the exact fraction `num / den` (both sources quote USD).
#[derive(Clone, Copy)]
struct Rate {
    num: i128,
    den: i128,
}

#[contract]
pub struct SoroswapVenue;

#[contractimpl]
impl SoroswapVenue {
    pub fn __constructor(
        env: Env,
        vault: Address,
        base: Address,
        receipt: Address,
        config: Config,
    ) {
        if base == receipt
            || config.reflector_max_age == 0
            || config.chainlink_max_age == 0
            || config.max_slippage_bps as i128 >= BPS
            || config.max_divergence_bps as i128 >= BPS
        {
            fail(&env, Error::BadConfig);
        }
        let base_decimals = TokenClient::new(&env, &base).decimals();
        let receipt_decimals = TokenClient::new(&env, &receipt).decimals();
        if base_decimals > 18 || receipt_decimals > 18 {
            fail(&env, Error::BadConfig);
        }
        let state = State {
            vault,
            base,
            receipt,
            base_decimals,
            receipt_decimals,
            cfg: config,
        };
        env.storage().instance().set(&Key::State, &state);
        bump_instance(&env);
    }

    pub fn config(env: Env) -> Config {
        load(&env).cfg
    }
}

#[contractimpl]
impl Venue for SoroswapVenue {
    fn vault(env: Env) -> Address {
        load(&env).vault
    }

    fn base(env: Env) -> Address {
        load(&env).base
    }

    fn receipt(env: Env) -> Address {
        load(&env).receipt
    }

    fn enter(env: Env, amount: i128) -> i128 {
        let s = load(&env);
        s.vault.require_auth();
        bump_instance(&env);
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        check_code(&env, &s.cfg);
        let rate = rate(&env, &s);
        // Smallest receipt amount whose conservative value is at least amount * (1 - slippage).
        let need = some(
            &env,
            mul_div_ceil(&env, amount, BPS - s.cfg.max_slippage_bps as i128, BPS),
        );
        let (num, den) = scaled(&env, &s, rate);
        let min_out = some(&env, mul_div_ceil(&env, need, den, num));
        swap(&env, &s, &s.base, &s.receipt, amount, min_out)
    }

    fn exit(env: Env, receipt_amount: i128) -> i128 {
        let s = load(&env);
        s.vault.require_auth();
        bump_instance(&env);
        if receipt_amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        // No code check: a changed hash must not trap members. The floor and the exact-amount authorization
        // still bound what a changed contract could take.
        let rate = rate(&env, &s);
        let min_out = exit_floor(&env, &s, rate, receipt_amount);
        if min_out <= 0 {
            fail(&env, Error::Dust);
        }
        swap(&env, &s, &s.receipt, &s.base, receipt_amount, min_out)
    }

    fn value(env: Env, receipt_amount: i128) -> i128 {
        if receipt_amount < 0 {
            fail(&env, Error::BadAmount);
        }
        // Nothing held is worth nothing whatever the feeds say.
        if receipt_amount == 0 {
            return 0;
        }
        let s = load(&env);
        let rate = rate(&env, &s);
        value_at(&env, &s, rate, receipt_amount)
    }

    /// Largest part of `receipt_amount` the pool can buy back at or above the oracle floor right now.
    /// The reserves only limit the answer; they never price anything.
    fn max_exit(env: Env, receipt_amount: i128) -> i128 {
        if receipt_amount < 0 {
            fail(&env, Error::BadAmount);
        }
        if receipt_amount == 0 {
            return 0;
        }
        let s = load(&env);
        let rate = rate(&env, &s);
        let pair = PairClient::new(&env, &s.cfg.pair);
        let (r0, r1) = pair.get_reserves();
        let (reserve_in, reserve_out) = if pair.token_0() == s.receipt {
            (r0, r1)
        } else {
            (r1, r0)
        };
        let fills = |x: i128| {
            let floor = exit_floor(&env, &s, rate, x);
            floor > 0 && amm_out(&env, x, reserve_in, reserve_out) >= floor
        };
        if fills(receipt_amount) {
            return receipt_amount;
        }
        let (mut lo, mut hi) = (0i128, receipt_amount);
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            // Too small to judge the price; search upwards from there.
            if exit_floor(&env, &s, rate, mid) < MIN_PARTIAL_FLOOR || fills(mid) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        if exit_floor(&env, &s, rate, lo) >= MIN_PARTIAL_FLOOR && fills(lo) {
            lo
        } else {
            0
        }
    }
}

fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

fn some(env: &Env, v: Option<i128>) -> i128 {
    v.unwrap_or_else(|| fail(env, Error::Overflow))
}

fn load(env: &Env) -> State {
    env.storage()
        .instance()
        .get(&Key::State)
        .unwrap_or_else(|| fail(env, Error::BadConfig))
}

fn check_code(env: &Env, c: &Config) {
    for (address, hash) in [
        (&c.router, &c.router_hash),
        (&c.factory, &c.factory_hash),
        (&c.pair, &c.pair_hash),
        (&c.reflector, &c.reflector_hash),
        (&c.chainlink, &c.chainlink_hash),
    ] {
        if address.executable() != Some(Executable::Wasm(hash.clone())) {
            fail(env, Error::CodeMismatch);
        }
    }
}

fn fresh(env: &Env, price: i128, timestamp: u64, max_age: u64) -> i128 {
    let now = env.ledger().timestamp();
    if price <= 0 || timestamp > now.saturating_add(MAX_FUTURE_SKEW) {
        fail(env, Error::PriceInvalid);
    }
    if now.saturating_sub(timestamp) > max_age {
        fail(env, Error::PriceStale);
    }
    price
}

fn reflector_price(env: &Env, c: &Config, asset: &Symbol) -> i128 {
    let data =
        match ReflectorClient::new(env, &c.reflector).try_lastprice(&Asset::Other(asset.clone())) {
            Ok(Ok(Some(d))) => d,
            Ok(Ok(None)) => fail(env, Error::PriceMissing),
            _ => fail(env, Error::PriceMissing),
        };
    fresh(env, data.price, data.timestamp, c.reflector_max_age)
}

fn chainlink_price(env: &Env, c: &Config, feed: &BytesN<32>) -> i128 {
    let round =
        match ChainlinkClient::new(env, &c.chainlink).try_latest_round(feed, &CHAINLINK_DECIMALS) {
            Ok(Ok(r)) => r,
            _ => fail(env, Error::PriceMissing),
        };
    let answer = round
        .answer
        .to_i128()
        .unwrap_or_else(|| fail(env, Error::PriceInvalid));
    fresh(env, answer, round.timestamp, c.chainlink_max_age)
}

/// Both feeds must price both assets and agree. Returns the lower of the two rates.
fn rate(env: &Env, s: &State) -> Rate {
    let c = &s.cfg;
    let a = Rate {
        num: reflector_price(env, c, &c.reflector_receipt),
        den: reflector_price(env, c, &c.reflector_base),
    };
    let b = Rate {
        num: chainlink_price(env, c, &c.chainlink_receipt),
        den: chainlink_price(env, c, &c.chainlink_base),
    };
    // a < b  <=>  a.num * b.den < b.num * a.den
    let wide = |x: i128, y: i128| I256::from_i128(env, x).mul(&I256::from_i128(env, y));
    let (left, right) = (wide(a.num, b.den), wide(b.num, a.den));
    let (low, high, rate) = if left <= right {
        (left, right, a)
    } else {
        (right, left, b)
    };
    let limit = low.mul(&I256::from_i128(env, c.max_divergence_bps as i128));
    if high.sub(&low).mul(&I256::from_i128(env, BPS)) > limit {
        fail(env, Error::PriceDivergence);
    }
    rate
}

/// The rate between token atoms: `base_atoms = receipt_atoms * num / den`.
fn scaled(env: &Env, s: &State, r: Rate) -> (i128, i128) {
    let shift = |x: i128, decimals: u32| some(env, 10i128.pow(decimals).checked_mul(x));
    if s.base_decimals >= s.receipt_decimals {
        (shift(r.num, s.base_decimals - s.receipt_decimals), r.den)
    } else {
        (r.num, shift(r.den, s.receipt_decimals - s.base_decimals))
    }
}

fn value_at(env: &Env, s: &State, rate: Rate, amount: i128) -> i128 {
    let (num, den) = scaled(env, s, rate);
    some(env, mul_div_floor(env, amount, num, den))
}

fn exit_floor(env: &Env, s: &State, rate: Rate, amount: i128) -> i128 {
    let value = value_at(env, s, rate, amount);
    some(
        env,
        mul_div_ceil(env, value, BPS - s.cfg.max_slippage_bps as i128, BPS),
    )
}

/// The pinned pair's constant product with its 0.3 % fee (soroswap/core@2adfed2e).
fn amm_out(env: &Env, amount_in: i128, reserve_in: i128, reserve_out: i128) -> i128 {
    let less = amount_in - some(env, mul_div_ceil(env, amount_in, 3, 1000));
    let den = some(env, reserve_in.checked_add(less));
    if less <= 0 || reserve_out <= 0 || den <= 0 {
        return 0;
    }
    some(env, mul_div_floor(env, less, reserve_out, den))
}

/// Pulls `amount` of `token_in` from the vault, swaps exactly that through the router, checks the venue's own
/// balance change against `min_out` and pays the vault. The venue ends with the balances it started with.
fn swap(
    env: &Env,
    s: &State,
    token_in: &Address,
    token_out: &Address,
    amount: i128,
    min_out: i128,
) -> i128 {
    let c = &s.cfg;
    let router = RouterClient::new(env, &c.router);
    if router.get_factory() != c.factory || router.router_pair_for(&s.base, &s.receipt) != c.pair {
        fail(env, Error::RouteMismatch);
    }
    let me = env.current_contract_address();
    let input = TokenClient::new(env, token_in);
    let output = TokenClient::new(env, token_out);
    // Tokens sent to the venue unasked are part of the starting balance, so they are never used or paid out.
    let in_start = input.balance(&me);
    let out_start = output.balance(&me);
    input.transfer(&s.vault, &me, &amount);
    if input.balance(&me) - in_start != amount {
        fail(env, Error::BalanceMismatch);
    }
    // The only thing the router may move out of the venue: exactly `amount`, to the pinned pair.
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token_in.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (me.clone(), c.pair.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
    // The router requires the ledger time to be strictly before the deadline.
    router.swap_exact_tokens_for_tokens(
        &amount,
        &min_out,
        &vec![env, token_in.clone(), token_out.clone()],
        &me,
        &(env.ledger().timestamp() + 1),
    );
    // Exact-input swap: anything else means the route did not behave as pinned.
    if input.balance(&me) != in_start {
        fail(env, Error::BalanceMismatch);
    }
    let received = output.balance(&me) - out_start;
    if received < min_out {
        fail(env, Error::MinOut);
    }
    output.transfer(&me, &s.vault, &received);
    if output.balance(&me) != out_start {
        fail(env, Error::BalanceMismatch);
    }
    Swapped {
        token_in: token_in.clone(),
        amount_in: amount,
        amount_out: received,
        min_out,
    }
    .publish(env);
    received
}
