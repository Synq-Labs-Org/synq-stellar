//! The part of Blend this vault uses: non-collateral supply. Types mirror blend-contracts-v2 `pool` at
//! commit 0bf9b74d22affa230554c0422d29936011c61e75, as `group-vault/src/blend.rs` does. Declared here
//! because depending on that crate would export its functions from this contract.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contractclient, contracttype, symbol_short, token, vec, Address, Env, IntoVal, Map, Vec,
};
use sync_common::{mul_div_ceil, mul_div_floor};

use crate::{fail, Error};

const SCALAR_7: i128 = 10_000_000;
const SCALAR_12: i128 = 1_000_000_000_000;

const REQUEST_SUPPLY: u32 = 0;
const REQUEST_WITHDRAW: u32 = 1;

#[contracttype]
#[derive(Clone)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contracttype]
#[derive(Clone)]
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
#[derive(Clone)]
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
#[derive(Clone)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[contractclient(name = "PoolClient")]
#[allow(dead_code)]
pub trait BlendPool {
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

/// The vault's supply of one asset in one pool.
pub struct Position {
    pub b_tokens: i128,
    pub reserve: Reserve,
}

impl Position {
    fn overflow(env: &Env) -> ! {
        fail(env, Error::Overflow)
    }

    /// Underlying value of `b_tokens`, rounded down.
    pub fn value_of(&self, env: &Env, b_tokens: i128) -> i128 {
        mul_div_floor(env, b_tokens, self.reserve.data.b_rate, SCALAR_12)
            .unwrap_or_else(|| Self::overflow(env))
    }

    pub fn floor(&self, env: &Env) -> i128 {
        self.value_of(env, self.b_tokens)
    }

    pub fn ceil(&self, env: &Env) -> i128 {
        mul_div_ceil(env, self.b_tokens, self.reserve.data.b_rate, SCALAR_12)
            .unwrap_or_else(|| Self::overflow(env))
    }

    /// The most of `want` this pool pays the vault now: the position, the pool's cash, and the rule
    /// that a withdrawal may not take utilisation to 100%.
    pub fn payable(&self, env: &Env, pool: &Address, asset: &Address, want: i128) -> i128 {
        let r = &self.reserve.data;
        let mut free_b = r.b_supply;
        if r.d_supply > 0 {
            let owed = mul_div_ceil(env, r.d_supply, r.d_rate, SCALAR_12)
                .unwrap_or_else(|| Self::overflow(env));
            let must_remain = mul_div_ceil(env, owed, SCALAR_7, SCALAR_7 - 1)
                .unwrap_or_else(|| Self::overflow(env));
            let kept = mul_div_ceil(env, must_remain, SCALAR_12, r.b_rate)
                .unwrap_or_else(|| Self::overflow(env));
            free_b = free_b.saturating_sub(kept).max(0);
        }
        let cash = token::Client::new(env, asset).balance(pool);
        want.min(cash)
            .max(0)
            .min(self.floor(env))
            .min(self.value_of(env, free_b))
    }
}

pub fn b_tokens(positions: &Positions, reserve: &Reserve) -> i128 {
    positions.supply.get(reserve.config.index).unwrap_or(0)
}

/// Reads a position. A pool that cannot answer fails the call with its own error.
pub fn position(env: &Env, pool: &Address, asset: &Address) -> Position {
    let client = PoolClient::new(env, pool);
    let reserve = client.get_reserve(asset);
    let positions = client.get_positions(&env.current_contract_address());
    Position {
        b_tokens: b_tokens(&positions, &reserve),
        reserve,
    }
}

/// As `position`, but an unreadable pool is `None`.
pub fn try_position(env: &Env, pool: &Address, asset: &Address) -> Option<Position> {
    let client = PoolClient::new(env, pool);
    let reserve = client.try_get_reserve(asset).ok()?.ok()?;
    let positions = client
        .try_get_positions(&env.current_contract_address())
        .ok()?
        .ok()?;
    Some(Position {
        b_tokens: b_tokens(&positions, &reserve),
        reserve,
    })
}

/// Supplies `amount`, authorizing exactly one `asset.transfer(vault, pool, amount)` under `submit`.
/// No allowance is created.
pub fn supply(env: &Env, pool: &Address, asset: &Address, amount: i128) -> Positions {
    let me = env.current_contract_address();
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
    submit(env, pool, REQUEST_SUPPLY, asset, amount)
}

/// Withdraws to the vault. The pool gets no authority over the vault's tokens.
pub fn withdraw(env: &Env, pool: &Address, asset: &Address, amount: i128) -> Positions {
    submit(env, pool, REQUEST_WITHDRAW, asset, amount)
}

fn submit(env: &Env, pool: &Address, kind: u32, asset: &Address, amount: i128) -> Positions {
    let me = env.current_contract_address();
    let requests = vec![
        env,
        Request {
            request_type: kind,
            address: asset.clone(),
            amount,
        },
    ];
    PoolClient::new(env, pool).submit(&me, &me, &me, &requests)
}
