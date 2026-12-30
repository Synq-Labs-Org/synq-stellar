//! LOCAL_UPSTREAM: the DeFindex venue against the real DeFindex factory, vault and Blend strategy WASM and
//! the real Blend v2 WASM (hashes equal to testnet), in the local host. Prices come from Blend's testnet
//! price-mock WASM, so they are fixtures. The Blend setup is adapted from contracts/tests/tests/upstream_blend.rs
//! (blend-contract-sdk ab850bc, MIT). The vault owner is the TEST-ONLY contract in `examples/`.
//! Fetch the WASM first: tests/wasm/fetch-wasm.sh, then
//! `cargo test -p sync-venue-defindex --features upstream`.
#![allow(clippy::inconsistent_digit_grouping, clippy::too_many_arguments)]

#[allow(unused_attributes)]
#[path = "../examples/test_vault_owner.rs"]
mod owner;

use owner::{TestVaultOwner, TestVaultOwnerClient};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, Map, String, Symbol, Val, Vec,
};
use sync_venue_defindex::{DeFindexVenue, DeFindexVenueClient};

mod pool {
    soroban_sdk::contractimport!(file = "tests/wasm/pool.wasm");
}
mod backstop {
    soroban_sdk::contractimport!(file = "tests/wasm/backstop.wasm");
}
mod emitter {
    soroban_sdk::contractimport!(file = "tests/wasm/emitter.wasm");
}
mod pool_factory {
    soroban_sdk::contractimport!(file = "tests/wasm/pool_factory.wasm");
}
mod comet {
    soroban_sdk::contractimport!(file = "tests/wasm/comet.wasm");
}
mod oracle {
    soroban_sdk::contractimport!(file = "tests/wasm/oracle.wasm");
}
mod dfx {
    soroban_sdk::contractimport!(file = "tests/wasm/defindex_vault.wasm");
}
mod dfx_factory {
    soroban_sdk::contractimport!(file = "tests/wasm/defindex_factory.wasm");
}
mod strategy {
    soroban_sdk::contractimport!(file = "tests/wasm/blend_strategy.wasm");
}

const UNIT: i128 = 10_000_000;
const VAULT_FEE_BPS: u32 = 1_000;

struct H {
    env: Env,
    usdc: Address,
    xlm: Address,
    pool: Address,
    df: Address,
    strategy: Address,
    manager: Address,
    agent: Address,
    seeder: Address,
    admin: Address,
    owner: Address,
    venue: Address,
}

fn blend(e: &Env, usdc: &Address) -> (Address, Address, Address) {
    let admin = Address::generate(e);
    let sac = || {
        e.register_stellar_asset_contract_v2(admin.clone())
            .address()
    };
    let (blnd, lp_usdc, xlm) = (sac(), sac(), sac());
    let emitter_id = e.register(emitter::WASM, ());
    let backstop_id = Address::generate(e);
    let factory_id = Address::generate(e);
    let comet_id = e.register(comet::WASM, ());
    StellarAssetClient::new(e, &blnd).mint(&admin, &(1_000_0000000 * 2001));
    StellarAssetClient::new(e, &lp_usdc).mint(&admin, &(25_0000000 * 2001));
    let lp = comet::Client::new(e, &comet_id);
    lp.init(
        &admin,
        &vec![e, blnd.clone(), lp_usdc.clone()],
        &vec![e, 8000000, 2000000],
        &vec![e, 1_000_0000000, 25_0000000],
        &30000,
    );
    lp.join_pool(
        &199_900_0000000,
        &vec![e, 1_000_0000000 * 2000, 25_0000000 * 2000],
        &admin,
    );
    StellarAssetClient::new(e, &blnd).set_admin(&emitter_id);
    emitter::Client::new(e, &emitter_id).initialize(&blnd, &backstop_id, &comet_id);
    e.register_at(
        &backstop_id,
        backstop::WASM,
        (
            comet_id,
            emitter_id,
            blnd.clone(),
            lp_usdc,
            factory_id.clone(),
            Vec::<(Address, i128)>::new(e),
        ),
    );
    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    e.register_at(
        &factory_id,
        pool_factory::WASM,
        (pool_factory::PoolInitMeta {
            backstop: backstop_id.clone(),
            blnd_id: blnd.clone(),
            pool_hash,
        },),
    );
    let oracle_id = e.register(oracle::WASM, ());
    let o = oracle::Client::new(e, &oracle_id);
    o.set_data(
        &admin,
        &oracle::Asset::Other(Symbol::new(e, "USD")),
        &vec![
            e,
            oracle::Asset::Stellar(usdc.clone()),
            oracle::Asset::Stellar(xlm.clone()),
        ],
        &7,
        &300,
    );
    o.set_price(&vec![e, 1_0000000, 1_0000000], &e.ledger().timestamp());
    let pool_id = pool_factory::Client::new(e, &factory_id).deploy(
        &admin,
        &String::from_str(e, "test"),
        &BytesN::<32>::random(e),
        &oracle_id,
        &1000000,
        &4,
        &0,
    );
    let p = pool::Client::new(e, &pool_id);
    let cfg = pool::ReserveConfig {
        decimals: 7,
        c_factor: 9000000,
        l_factor: 9000000,
        util: 7500000,
        max_util: 9500000,
        r_base: 100000,
        r_one: 500000,
        r_two: 5000000,
        r_three: 15000000,
        reactivity: 20,
        index: 0,
        supply_cap: 100_000_000_0000000,
        enabled: true,
    };
    for a in [usdc, &xlm] {
        p.queue_set_reserve(a, &cfg);
        p.set_reserve(a);
    }
    backstop::Client::new(e, &backstop_id).deposit(&admin, &pool_id, &50_000_0000000);
    p.set_status(&3);
    assert_eq!(p.update_status(), 1);
    (pool_id, xlm, blnd)
}

impl H {
    fn new() -> H {
        let env = Env::default();
        let e = &env;
        e.cost_estimate().budget().reset_unlimited();
        e.ledger().with_mut(|l| {
            l.timestamp = 1_800_000_000;
            l.sequence_number = 1_000;
            l.min_temp_entry_ttl = 3_000_000;
            l.min_persistent_entry_ttl = 3_000_000;
            l.max_entry_ttl = 3_100_000;
        });
        e.mock_all_auths();
        let [admin, manager, agent, seeder, receiver] =
            core::array::from_fn(|_| Address::generate(e));
        let usdc = e
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let (pool, xlm, blnd) = blend(e, &usdc);

        let vault_hash = e.deployer().upload_contract_wasm(dfx::WASM);
        let factory = e.register(
            dfx_factory::WASM,
            (admin.clone(), receiver, 2000u32, vault_hash.clone()),
        );
        let init: Vec<Val> = vec![
            e,
            pool.into_val(e),
            blnd.into_val(e),
            // Router: only `harvest` would call it.
            Address::generate(e).into_val(e),
            40i128.into_val(e),
            manager.into_val(e),
        ];
        let strategy = e.register(strategy::WASM, (usdc.clone(), init));
        let roles: Map<u32, Address> =
            Map::from_array(e, [0u32, 1, 2, 3].map(|role| (role, manager.clone())));
        let df = dfx_factory::Client::new(e, &factory).create_defindex_vault(
            &roles,
            &VAULT_FEE_BPS,
            &vec![
                e,
                dfx_factory::AssetStrategySet {
                    address: usdc.clone(),
                    strategies: vec![
                        e,
                        dfx_factory::Strategy {
                            address: strategy.clone(),
                            name: String::from_str(e, "blend-usdc"),
                            paused: false,
                        },
                    ],
                },
            ],
            &Address::generate(e),
            &Map::from_array(
                e,
                [("name", "Test"), ("symbol", "TDF")]
                    .map(|(k, v)| (String::from_str(e, k), String::from_str(e, v))),
            ),
            &false,
        );

        // Seed, then invest: the vault only auto-invests in the ratio it already has.
        StellarAssetClient::new(e, &usdc).mint(&seeder, &(100 * UNIT));
        let dv = dfx::Client::new(e, &df);
        dv.deposit(&vec![e, 100 * UNIT], &vec![e, 100 * UNIT], &seeder, &false);
        dv.rebalance(
            &manager,
            &vec![e, dfx::Instruction::Invest(strategy.clone(), 100 * UNIT)],
        );

        let owner = e.register(TestVaultOwner, (admin.clone(),));
        StellarAssetClient::new(e, &usdc).mint(&owner, &(1_000 * UNIT));
        let venue = e.register(
            DeFindexVenue,
            (
                owner.clone(),
                usdc.clone(),
                df.clone(),
                strategy.clone(),
                pool.clone(),
                vault_hash,
                e.deployer().upload_contract_wasm(strategy::WASM),
                e.deployer().upload_contract_wasm(pool::WASM),
            ),
        );
        e.set_auths(&[]);
        H {
            usdc,
            xlm,
            pool,
            df,
            strategy,
            manager,
            agent,
            seeder,
            admin,
            owner,
            venue,
            env,
        }
    }

    fn venue(&self) -> DeFindexVenueClient<'_> {
        DeFindexVenueClient::new(&self.env, &self.venue)
    }

    fn token(&self, t: &Address) -> TokenClient<'_> {
        TokenClient::new(&self.env, t)
    }

    /// Signs exactly one root invocation as `who`. Nested contract auth is not mocked.
    fn sign(&self, who: &Address, contract: &Address, f: &str, args: Vec<Val>) {
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract,
                fn_name: f,
                args,
                sub_invokes: &[],
            },
        }]);
    }

    fn enter(&self, amount: i128) -> i128 {
        self.sign(
            &self.admin,
            &self.owner,
            "enter",
            (self.venue.clone(), amount).into_val(&self.env),
        );
        TestVaultOwnerClient::new(&self.env, &self.owner).enter(&self.venue, &amount)
    }

    fn exit(&self, shares: i128) -> i128 {
        self.sign(
            &self.admin,
            &self.owner,
            "exit",
            (self.venue.clone(), shares).into_val(&self.env),
        );
        TestVaultOwnerClient::new(&self.env, &self.owner).exit(&self.venue, &shares)
    }

    /// Borrows USDC so that supplied funds earn, then moves time forward.
    fn accrue(&self, borrow: i128, secs: u64) {
        let e = &self.env;
        e.mock_all_auths();
        let borrower = Address::generate(e);
        StellarAssetClient::new(e, &self.xlm).mint(&borrower, &(1_000_000 * UNIT));
        pool::Client::new(e, &self.pool).submit(
            &borrower,
            &borrower,
            &borrower,
            &vec![
                e,
                pool::Request {
                    request_type: 2,
                    address: self.xlm.clone(),
                    amount: 1_000_000 * UNIT,
                },
                pool::Request {
                    request_type: 4,
                    address: self.usdc.clone(),
                    amount: borrow,
                },
            ],
        );
        e.set_auths(&[]);
        e.ledger().with_mut(|l| {
            l.timestamp += secs;
            l.sequence_number += (secs / 5) as u32;
        });
    }
}

#[test]
fn upstream_enter_and_exit_reconcile_and_the_venue_keeps_nothing() {
    let h = H::new();
    let e = &h.env;
    // Tokens sent to the venue unasked are neither used nor credited.
    e.mock_all_auths();
    StellarAssetClient::new(e, &h.usdc).mint(&h.venue, &77);
    e.set_auths(&[]);

    let pool_supplied_before = h.token(&h.usdc).balance(&h.pool);
    let shares = h.enter(200 * UNIT);
    assert!(shares > 0);
    assert_eq!(h.token(&h.df).balance(&h.owner), shares);
    assert_eq!(h.token(&h.usdc).balance(&h.owner), 800 * UNIT);
    // Really invested: the deposit is in the Blend pool, not idle in the DeFindex vault.
    assert!(h.token(&h.usdc).balance(&h.pool) - pool_supplied_before > 200 * UNIT - 10);
    assert!(h.token(&h.usdc).balance(&h.df) < 10);
    assert_eq!(h.token(&h.usdc).balance(&h.venue), 77);
    assert_eq!(h.token(&h.df).balance(&h.venue), 0);

    let value = h.venue().value(&shares);
    assert!(value <= 200 * UNIT && value > 200 * UNIT - 10, "{value}");
    assert_eq!(h.venue().max_exit(&shares), shares);

    let received = h.exit(shares);
    assert!(
        received >= value && received <= value + 10,
        "{received} {value}"
    );
    assert_eq!(h.token(&h.df).balance(&h.owner), 0);
    assert_eq!(h.token(&h.usdc).balance(&h.owner), 800 * UNIT + received);
    assert_eq!(h.token(&h.usdc).balance(&h.venue), 77);
    assert_eq!(h.token(&h.df).balance(&h.venue), 0);
}

#[test]
fn upstream_fees_are_reflected_in_value_exactly_once() {
    let h = H::new();
    let e = &h.env;
    let shares = h.enter(400 * UNIT);
    let dv = dfx::Client::new(e, &h.df);
    let st = strategy::Client::new(e, &h.strategy);
    let before = dv
        .fetch_total_managed_funds()
        .get_unchecked(0)
        .invested_amount;
    h.accrue(90 * UNIT, 90 * 86_400);

    let gross = st.balance(&h.df);
    let gain = gross - before;
    assert!(gain > UNIT / 10, "{gain}");
    let fee = gain * i128::from(VAULT_FEE_BPS) / 10_000;
    let idle = h.token(&h.usdc).balance(&h.df);
    let expected = (idle + gross - fee) * shares / dv.total_supply();
    let value = h.venue().value(&shares);
    assert_eq!(value, expected, "gross {gross} fee {fee}");
    // Calling again does not charge again.
    assert_eq!(h.venue().value(&shares), value);

    // Paying the locked fee out leaves the holder's value where it was.
    h.sign(
        &h.manager,
        &h.df,
        "distribute_fees",
        (h.manager.clone(),).into_val(e),
    );
    dv.distribute_fees(&h.manager);
    let after = h.venue().value(&shares);
    assert!((after - value).abs() <= 10, "{after} {value}");

    let received = h.exit(shares);
    assert!(
        received >= after && received <= after + 10,
        "{received} {after}"
    );
    assert!(received > 400 * UNIT, "yield net of fees was redeemed");
}

#[test]
fn upstream_max_exit_is_bounded_by_pool_liquidity() {
    let h = H::new();
    let shares = h.enter(400 * UNIT);
    // 500 supplied by the DeFindex vault; 460 borrowed.
    h.accrue(460 * UNIT, 3_600);
    let max = h.venue().max_exit(&shares);
    assert!(max > 0 && max < shares, "{max} {shares}");
    let value = h.venue().value(&max);
    let received = h.exit(max);
    assert!(received >= value, "{received} {value}");
}

#[test]
fn upstream_agent_cannot_reach_manager_rebalance_or_fee_functions() {
    let h = H::new();
    let e = &h.env;
    h.enter(100 * UNIT);
    h.accrue(100 * UNIT, 86_400);
    let dv = dfx::Client::new(e, &h.df);
    let st = strategy::Client::new(e, &h.strategy);
    let (a, s) = (h.agent.clone(), h.strategy.clone());
    let invest = vec![e, dfx::Instruction::Unwind(s.clone(), UNIT)];
    let hash = e.deployer().upload_contract_wasm(dfx::WASM);
    let managed = dv.fetch_total_managed_funds();
    let fees = dv.get_fees();

    // The agent signs each call itself: the worst a stolen agent key can do.
    macro_rules! denied {
        ($c:expr, $f:literal, $args:expr, $call:expr) => {{
            h.sign(&h.agent, $c, $f, $args.into_val(e));
            let got = $call;
            // Refused for lack of authority, not for some unrelated reason.
            let why = format!("{got:?}");
            assert!(
                got.is_err()
                    && [
                        "Unauthorized",
                        "#130",
                        "Abort",
                        "InvalidAction",
                        "NotUpgradable"
                    ]
                    .iter()
                    .any(|r| why.contains(r)),
                "{}: {why}",
                $f
            );
        }};
    }
    denied!(
        &h.df,
        "rebalance",
        (a.clone(), invest.clone()),
        dv.try_rebalance(&a, &invest)
    );
    denied!(
        &h.df,
        "rescue",
        (s.clone(), a.clone()),
        dv.try_rescue(&s, &a)
    );
    denied!(
        &h.df,
        "pause_strategy",
        (s.clone(), a.clone()),
        dv.try_pause_strategy(&s, &a)
    );
    denied!(
        &h.df,
        "unpause_strategy",
        (s.clone(), a.clone()),
        dv.try_unpause_strategy(&s, &a)
    );
    denied!(
        &h.df,
        "lock_fees",
        (Some(9000u32),),
        dv.try_lock_fees(&Some(9000))
    );
    denied!(
        &h.df,
        "release_fees",
        (s.clone(), 1i128),
        dv.try_release_fees(&s, &1)
    );
    denied!(
        &h.df,
        "distribute_fees",
        (a.clone(),),
        dv.try_distribute_fees(&a)
    );
    denied!(
        &h.df,
        "set_fee_receiver",
        (a.clone(), a.clone()),
        dv.try_set_fee_receiver(&a, &a)
    );
    denied!(&h.df, "set_manager", (a.clone(),), dv.try_set_manager(&a));
    denied!(
        &h.df,
        "set_emergency_manager",
        (a.clone(),),
        dv.try_set_emergency_manager(&a)
    );
    denied!(
        &h.df,
        "set_rebalance_manager",
        (a.clone(),),
        dv.try_set_rebalance_manager(&a)
    );
    denied!(&h.df, "upgrade", (hash.clone(),), dv.try_upgrade(&hash));
    denied!(
        &h.strategy,
        "withdraw",
        (UNIT, h.df.clone(), a.clone()),
        st.try_withdraw(&UNIT, &h.df, &a)
    );
    denied!(
        &h.strategy,
        "harvest",
        (a.clone(), None::<soroban_sdk::Bytes>),
        st.try_harvest(&a, &None)
    );
    denied!(
        &h.strategy,
        "set_keeper",
        (a.clone(),),
        st.try_set_keeper(&a)
    );
    // Nor can it move the vault owner's position through the venue.
    h.sign(&h.agent, &h.venue, "enter", (UNIT,).into_val(e));
    assert!(h.venue().try_enter(&UNIT).is_err());
    h.sign(&h.agent, &h.venue, "exit", (UNIT,).into_val(e));
    assert!(h.venue().try_exit(&UNIT).is_err());

    assert_eq!(dv.get_manager(), h.manager);
    assert_eq!(dv.get_fee_receiver(), h.manager);
    assert_eq!(dv.get_fees(), fees);
    assert_eq!(
        dv.fetch_total_managed_funds().get_unchecked(0).idle_amount,
        managed.get_unchecked(0).idle_amount
    );

    // Positive control: the same call succeeds for the manager.
    h.sign(
        &h.manager,
        &h.df,
        "rebalance",
        (h.manager.clone(), invest.clone()).into_val(e),
    );
    dv.rebalance(&h.manager, &invest);
}

#[test]
fn upstream_enter_refuses_a_paused_strategy_and_exit_still_works() {
    let h = H::new();
    let e = &h.env;
    let shares = h.enter(100 * UNIT);
    let dv = dfx::Client::new(e, &h.df);
    h.sign(
        &h.manager,
        &h.df,
        "rescue",
        (h.strategy.clone(), h.manager.clone()).into_val(e),
    );
    dv.rescue(&h.strategy, &h.manager);
    h.sign(
        &h.admin,
        &h.owner,
        "enter",
        (h.venue.clone(), UNIT).into_val(e),
    );
    assert!(TestVaultOwnerClient::new(e, &h.owner)
        .try_enter(&h.venue, &UNIT)
        .is_err());
    let value = h.venue().value(&shares);
    assert!(h.exit(shares) >= value);
    assert_eq!(h.token(&h.usdc).balance(&h.seeder), 0);
}
