//! Hand-written doubles of the Blend pool and its SEP-40 oracle. The pool follows the upstream
//! rounding and token-movement rules for the request types the vault uses (commit 0bf9b74), with no
//! interest model: tests set the rates directly. Not evidence of anything about real Blend.

use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env, Map, Vec};
use sync_common::{mul_div_ceil, mul_div_floor};
use sync_group_vault::blend::{
    Asset, PoolConfig, Positions, PriceData, Request, Reserve, ReserveConfig, ReserveData,
    SCALAR_12,
};

#[contracttype]
#[derive(Clone)]
enum Key {
    Oracle,
    List,
    Reserve(Address),
    Positions(Address),
    /// Test-only misbehaviour: amount to pull from the spender instead of the requested one.
    PullOverride,
    /// Test-only misbehaviour: amount to pay out instead of the requested one.
    PushOverride,
}

#[contract]
pub struct FixturePool;

fn positions(env: &Env, who: &Address) -> Positions {
    env.storage()
        .persistent()
        .get(&Key::Positions(who.clone()))
        .unwrap_or_else(|| Positions {
            liabilities: Map::new(env),
            collateral: Map::new(env),
            supply: Map::new(env),
        })
}

fn reserve(env: &Env, asset: &Address) -> Reserve {
    env.storage()
        .persistent()
        .get(&Key::Reserve(asset.clone()))
        .expect("unknown reserve")
}

fn bump(m: &mut Map<u32, i128>, k: u32, d: i128) {
    let v = m.get(k).unwrap_or(0) + d;
    assert!(v >= 0, "negative position");
    if v == 0 {
        m.remove(k);
    } else {
        m.set(k, v);
    }
}

#[contractimpl]
impl FixturePool {
    pub fn __constructor(env: Env, oracle: Address) {
        env.storage().instance().set(&Key::Oracle, &oracle);
        env.storage()
            .instance()
            .set(&Key::List, &Vec::<Address>::new(&env));
    }

    pub fn add_reserve(env: Env, asset: Address) {
        let mut list: Vec<Address> = env.storage().instance().get(&Key::List).unwrap();
        let r = Reserve {
            asset: asset.clone(),
            config: ReserveConfig {
                index: list.len(),
                decimals: 7,
                c_factor: 9_000_000,
                l_factor: 9_000_000,
                util: 8_000_000,
                max_util: 9_500_000,
                r_base: 0,
                r_one: 0,
                r_two: 0,
                r_three: 0,
                reactivity: 0,
                supply_cap: i128::MAX,
                enabled: true,
            },
            data: ReserveData {
                d_rate: SCALAR_12,
                b_rate: SCALAR_12,
                ir_mod: 10_000_000,
                b_supply: 0,
                d_supply: 0,
                backstop_credit: 0,
                last_time: 0,
            },
            scalar: 10_000_000,
        };
        list.push_back(asset.clone());
        env.storage().instance().set(&Key::List, &list);
        env.storage().persistent().set(&Key::Reserve(asset), &r);
    }

    pub fn set_rates(env: Env, asset: Address, b_rate: i128, d_rate: i128) {
        let mut r = reserve(&env, &asset);
        r.data.b_rate = b_rate;
        r.data.d_rate = d_rate;
        env.storage().persistent().set(&Key::Reserve(asset), &r);
    }

    /// Test-only: debt owed to the pool by third parties.
    pub fn set_borrowed(env: Env, asset: Address, d_tokens: i128) {
        let mut r = reserve(&env, &asset);
        r.data.d_supply = d_tokens;
        env.storage().persistent().set(&Key::Reserve(asset), &r);
    }

    pub fn set_pull_override(env: Env, amount: i128) {
        env.storage().instance().set(&Key::PullOverride, &amount);
    }

    pub fn set_push_override(env: Env, amount: i128) {
        env.storage().instance().set(&Key::PushOverride, &amount);
    }

    pub fn get_config(env: Env) -> PoolConfig {
        PoolConfig {
            oracle: env.storage().instance().get(&Key::Oracle).unwrap(),
            min_collateral: 0,
            bstop_rate: 0,
            status: 0,
            max_positions: 8,
        }
    }

    pub fn get_reserve_list(env: Env) -> Vec<Address> {
        env.storage().instance().get(&Key::List).unwrap()
    }

    pub fn get_reserve(env: Env, asset: Address) -> Reserve {
        reserve(&env, &asset)
    }

    pub fn get_positions(env: Env, address: Address) -> Positions {
        positions(&env, &address)
    }

    pub fn submit(
        env: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions {
        spender.require_auth();
        if from != spender {
            from.require_auth();
        }
        let me = env.current_contract_address();
        let mut pos = positions(&env, &from);
        for q in requests.iter() {
            assert!(q.amount >= 0);
            let mut r = reserve(&env, &q.address);
            let i = r.config.index;
            let (b, d) = (r.data.b_rate, r.data.d_rate);
            let mut pull = 0i128;
            let mut push = 0i128;
            match q.request_type {
                0 | 2 => {
                    let minted = mul_div_floor(&env, q.amount, SCALAR_12, b).unwrap();
                    let map = if q.request_type == 0 {
                        &mut pos.supply
                    } else {
                        &mut pos.collateral
                    };
                    bump(map, i, minted);
                    r.data.b_supply += minted;
                    pull = q.amount;
                }
                1 | 3 => {
                    let map = if q.request_type == 1 {
                        &mut pos.supply
                    } else {
                        &mut pos.collateral
                    };
                    let have = map.get(i).unwrap_or(0);
                    let mut burn = mul_div_ceil(&env, q.amount, SCALAR_12, b).unwrap();
                    let mut out = q.amount;
                    if burn > have {
                        burn = have;
                        out = mul_div_floor(&env, have, b, SCALAR_12).unwrap();
                    }
                    bump(map, i, -burn);
                    r.data.b_supply -= burn;
                    // Upstream `require_utilization_below_100`.
                    if r.data.d_supply > 0 {
                        let owed = mul_div_ceil(&env, r.data.d_supply, d, SCALAR_12).unwrap();
                        let left = mul_div_floor(&env, r.data.b_supply, b, SCALAR_12).unwrap();
                        assert!(
                            left > 0
                                && mul_div_ceil(&env, owed, 10_000_000, left).unwrap() < 10_000_000,
                            "utilization"
                        );
                    }
                    push = out;
                }
                4 => {
                    let minted = mul_div_ceil(&env, q.amount, SCALAR_12, d).unwrap();
                    bump(&mut pos.liabilities, i, minted);
                    r.data.d_supply += minted;
                    push = q.amount;
                }
                5 => {
                    let have = pos.liabilities.get(i).unwrap_or(0);
                    let mut burn = mul_div_floor(&env, q.amount, SCALAR_12, d).unwrap();
                    pull = q.amount;
                    if burn > have {
                        burn = have;
                        push = q.amount - mul_div_ceil(&env, have, d, SCALAR_12).unwrap();
                    }
                    bump(&mut pos.liabilities, i, -burn);
                    r.data.d_supply -= burn;
                }
                _ => panic!("unsupported request"),
            }
            env.storage()
                .persistent()
                .set(&Key::Reserve(q.address.clone()), &r);
            let t = token::Client::new(&env, &q.address);
            if pull > 0 {
                let pull = env
                    .storage()
                    .instance()
                    .get(&Key::PullOverride)
                    .unwrap_or(pull);
                t.transfer(&spender, &me, &pull);
            }
            if push > 0 {
                let push = env
                    .storage()
                    .instance()
                    .get(&Key::PushOverride)
                    .unwrap_or(push);
                t.transfer(&me, &to, &push);
            }
        }
        env.storage().persistent().set(&Key::Positions(from), &pos);
        pos
    }
}

#[contract]
pub struct FixtureOracle;

#[contractimpl]
impl FixtureOracle {
    pub fn set_price(env: Env, asset: Address, price: i128, timestamp: u64) {
        env.storage()
            .persistent()
            .set(&asset, &PriceData { price, timestamp });
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Stellar(a) => env.storage().persistent().get(&a),
            Asset::Other(_) => None,
        }
    }
}
