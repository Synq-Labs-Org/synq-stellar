//! The only place that knows about Blend. Types mirror blend-contracts-v2 `pool` at commit
//! 0bf9b74d22affa230554c0422d29936011c61e75 (https://github.com/blend-capital/blend-contracts-v2):
//! `pool/src/contract.rs`, `pool/src/storage.rs`, `pool/src/pool/{actions,reserve,user,health_factor}.rs`.
//!
//! The testnet interface was confirmed live in `docs/preflight/blend.md`.
//!
//! `get_reserve` returns the reserve with interest accrued to the current ledger, so every valuation here
//! uses live rates. b and d rates have 12 decimals; collateral and liability factors have 7.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contractclient, contracttype, panic_with_error, symbol_short, vec, Address, Env, IntoVal, Map,
    Symbol, Vec,
};
use sync_common::{action, mul_div_ceil, mul_div_floor, BPS};

use crate::Error;

pub const SCALAR_7: i128 = 10_000_000;
pub const SCALAR_12: i128 = 1_000_000_000_000;

pub const REQUEST_SUPPLY: u32 = 0;
pub const REQUEST_WITHDRAW: u32 = 1;
pub const REQUEST_SUPPLY_COLLATERAL: u32 = 2;
pub const REQUEST_WITHDRAW_COLLATERAL: u32 = 3;
pub const REQUEST_BORROW: u32 = 4;
pub const REQUEST_REPAY: u32 = 5;

#[contracttype]
#[derive(Clone, Debug)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct PoolConfig {
    pub oracle: Address,
    pub min_collateral: i128,
    pub bstop_rate: u32,
    pub status: u32,
    pub max_positions: u32,
}

#[contractclient(name = "PoolClient")]
pub trait BlendPool {
    fn get_config(env: Env) -> PoolConfig;
    fn get_reserve_list(env: Env) -> Vec<Address>;
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn get_positions(env: Env, address: Address) -> Positions;
    fn submit(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
}

/// SEP-40 price feed, as read by the Blend pool.
#[contracttype]
#[derive(Clone, Debug)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait PriceFeed {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

/// The vault's position in one pool, in underlying atoms of the base asset.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolPosition {
    /// Non-collateral supply, rounded down.
    pub supply: i128,
    /// Collateral supply, rounded down.
    pub collateral: i128,
    /// Base asset debt, rounded up.
    pub debt: i128,
    /// True when the vault owes any asset other than the base asset in this pool.
    pub foreign_debt: bool,
    /// True when the pool holds no position of any kind for the vault.
    pub empty: bool,
    /// True when the vault owes anything at all in this pool.
    pub has_debt: bool,
}

fn overflow(env: &Env) -> ! {
    panic_with_error!(env, Error::Overflow)
}

fn supply_value(env: &Env, b_tokens: i128, b_rate: i128) -> i128 {
    mul_div_floor(env, b_tokens, b_rate, SCALAR_12).unwrap_or_else(|| overflow(env))
}

fn debt_value(env: &Env, d_tokens: i128, d_rate: i128) -> i128 {
    mul_div_ceil(env, d_tokens, d_rate, SCALAR_12).unwrap_or_else(|| overflow(env))
}

fn any_nonzero(m: &Map<u32, i128>) -> bool {
    m.values().iter().any(|v| v != 0)
}

pub fn position(env: &Env, pool: &Address, base: &Address) -> PoolPosition {
    let client = PoolClient::new(env, pool);
    let p = client.get_positions(&env.current_contract_address());
    let has_supply = any_nonzero(&p.supply) || any_nonzero(&p.collateral);
    let has_debt = any_nonzero(&p.liabilities);
    let mut out = PoolPosition {
        supply: 0,
        collateral: 0,
        debt: 0,
        foreign_debt: false,
        empty: !has_supply && !has_debt,
        has_debt,
    };
    if out.empty {
        return out;
    }
    let r = client.get_reserve(base);
    let idx = r.config.index;
    out.supply = supply_value(env, p.supply.get(idx).unwrap_or(0), r.data.b_rate);
    out.collateral = supply_value(env, p.collateral.get(idx).unwrap_or(0), r.data.b_rate);
    out.debt = debt_value(env, p.liabilities.get(idx).unwrap_or(0), r.data.d_rate);
    out.foreign_debt = p.liabilities.iter().any(|(i, v)| i != idx && v != 0);
    out
}

/// The vault's debt in `asset` in one pool, rounded up.
pub fn debt_of(env: &Env, pool: &Address, asset: &Address) -> i128 {
    let client = PoolClient::new(env, pool);
    let p = client.get_positions(&env.current_contract_address());
    if !any_nonzero(&p.liabilities) {
        return 0;
    }
    let list = client.get_reserve_list();
    match list.first_index_of(asset) {
        Some(idx) => match p.liabilities.get(idx) {
            Some(d) => debt_value(env, d, client.get_reserve(asset).data.d_rate),
            None => 0,
        },
        None => 0,
    }
}

/// Health factor in bps (effective collateral / effective liabilities), computed as the pool does.
/// `None` when the vault owes nothing in the pool. `max_age`, when given, bounds every price's age.
pub fn health_bps(env: &Env, pool: &Address, max_age: Option<u64>) -> Option<i128> {
    let client = PoolClient::new(env, pool);
    let p = client.get_positions(&env.current_contract_address());
    if !any_nonzero(&p.liabilities) {
        return None;
    }
    let oracle = OracleClient::new(env, &client.get_config().oracle);
    let list = client.get_reserve_list();
    let now = env.ledger().timestamp();
    let mut collateral_base: i128 = 0;
    let mut liability_base: i128 = 0;
    for (i, asset) in list.iter().enumerate() {
        let i = i as u32;
        let b = p.collateral.get(i).unwrap_or(0);
        let d = p.liabilities.get(i).unwrap_or(0);
        if b == 0 && d == 0 {
            continue;
        }
        let r = client.get_reserve(&asset);
        let price = oracle
            .lastprice(&Asset::Stellar(asset.clone()))
            .unwrap_or_else(|| panic_with_error!(env, Error::BadPrice));
        if price.price <= 0 || price.timestamp > now {
            panic_with_error!(env, Error::BadPrice);
        }
        if let Some(age) = max_age {
            if now - price.timestamp > age {
                panic_with_error!(env, Error::BadPrice);
            }
        }
        if b > 0 {
            let value = supply_value(env, b, r.data.b_rate);
            let effective = mul_div_floor(env, value, r.config.c_factor as i128, SCALAR_7)
                .unwrap_or_else(|| overflow(env));
            let in_base = mul_div_floor(env, price.price, effective, r.scalar)
                .unwrap_or_else(|| overflow(env));
            collateral_base = collateral_base
                .checked_add(in_base)
                .unwrap_or_else(|| overflow(env));
        }
        if d > 0 {
            let value = debt_value(env, d, r.data.d_rate);
            let effective = mul_div_ceil(env, value, SCALAR_7, r.config.l_factor as i128)
                .unwrap_or_else(|| overflow(env));
            let in_base = mul_div_ceil(env, price.price, effective, r.scalar)
                .unwrap_or_else(|| overflow(env));
            liability_base = liability_base
                .checked_add(in_base)
                .unwrap_or_else(|| overflow(env));
        }
    }
    if liability_base == 0 {
        // Debt exists but cannot be valued.
        panic_with_error!(env, Error::BadPrice);
    }
    Some(mul_div_floor(env, collateral_base, BPS, liability_base).unwrap_or_else(|| overflow(env)))
}

/// Splits a withdrawal of at most `want` into the largest (supply, collateral) requests the pool accepts
/// now, given the position values `supply` and `collateral`.
///
/// The pool rejects (error 1207) a withdrawal after which `ceil7(owed / supplied)` reaches 1.0, so at
/// least `ceil(owed * 1e7 / (1e7 - 1))` atoms must stay supplied. The bound is kept in b tokens because
/// the pool rounds each request's burn up separately. It is also capped at the pool's cash.
pub fn exit_amounts(
    env: &Env,
    pool: &Address,
    base: &Address,
    want: i128,
    supply: i128,
    collateral: i128,
) -> (i128, i128) {
    let r = PoolClient::new(env, pool).get_reserve(base);
    let b_rate = r.data.b_rate;
    let owed = debt_value(env, r.data.d_supply, r.data.d_rate);
    let mut free_b = r.data.b_supply;
    if owed > 0 {
        let must_remain =
            mul_div_ceil(env, owed, SCALAR_7, SCALAR_7 - 1).unwrap_or_else(|| overflow(env));
        let kept_b =
            mul_div_ceil(env, must_remain, SCALAR_12, b_rate).unwrap_or_else(|| overflow(env));
        free_b = free_b.saturating_sub(kept_b).max(0);
    }
    let cash = soroban_sdk::token::Client::new(env, base).balance(pool);
    let want = want.min(cash).max(0);
    let from_supply = want.min(supply).min(supply_value(env, free_b, b_rate));
    if from_supply > 0 {
        let burn =
            mul_div_ceil(env, from_supply, SCALAR_12, b_rate).unwrap_or_else(|| overflow(env));
        free_b = free_b.saturating_sub(burn).max(0);
    }
    let from_collateral = (want - from_supply)
        .min(collateral)
        .min(supply_value(env, free_b, b_rate));
    (from_supply, from_collateral)
}

pub fn request_type(env: &Env, a: u32) -> u32 {
    match a {
        action::SUPPLY => REQUEST_SUPPLY,
        action::WITHDRAW => REQUEST_WITHDRAW,
        action::SUPPLY_COLLATERAL => REQUEST_SUPPLY_COLLATERAL,
        action::WITHDRAW_COLLATERAL => REQUEST_WITHDRAW_COLLATERAL,
        action::BORROW => REQUEST_BORROW,
        action::REPAY => REQUEST_REPAY,
        _ => panic_with_error!(env, Error::BadAction),
    }
}

/// Submits requests with the vault as `from`, `spender` and `to`. When `pay` is given, authorizes exactly
/// one `asset.transfer(vault, pool, amount)` nested under `submit`; otherwise the pool gets no authority
/// over the vault's tokens at all. No allowance is ever created.
pub fn submit(env: &Env, pool: &Address, requests: Vec<Request>, pay: Option<(&Address, i128)>) {
    let me = env.current_contract_address();
    if let Some((asset, amount)) = pay {
        env.authorize_as_current_contract(vec![
            env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: asset.clone(),
                    fn_name: symbol_short!("transfer"),
                    args: (me.clone(), pool.clone(), amount).into_val(env),
                },
                sub_invocations: vec![env],
            }),
        ]);
    }
    PoolClient::new(env, pool).submit(&me, &me, &me, &requests);
}
