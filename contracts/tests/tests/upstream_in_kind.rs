//! LOCAL_UPSTREAM: `redeem_in_kind` from a vault holding a Blend position, DeFindex shares and a Soroswap
//! spot token, with every price feed dead. The DeFindex factory, vault and Blend strategy, Blend v2 and the
//! Soroswap router, factory and pair are the pinned upstream WASM. The Sync contracts run natively.
//! Reflector and Chainlink are fixtures, and Blend's prices come from its testnet price-mock WASM.
//! The Blend and DeFindex setup is adapted from `venue-defindex/tests/upstream.rs`.
//!
//! Fetch the WASM first: `venue-defindex/tests/wasm/fetch-wasm.sh` and `venue-soroswap/testdata/fetch-wasm.sh`.
#![allow(clippy::too_many_arguments)]
#![allow(clippy::inconsistent_digit_grouping)]

use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, BytesN as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, Map, String, Symbol, Val, Vec, I256,
};
use sync_authority::{Authority, AuthorityClient};
use sync_common::{action, Debt, MandateParams, NavQuote, PoolRule, Ticket};
use sync_group_vault::{in_kind::ReceiptAmount, GroupVault, GroupVaultClient};
use sync_mandate::{Mandate, MandateClient};
use sync_venue_defindex::DeFindexVenue;
use sync_venue_soroswap::{Asset, Config, PriceData, Round, SoroswapVenue};

mod pool {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/pool.wasm");
}
mod backstop {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/backstop.wasm");
}
mod emitter {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/emitter.wasm");
}
mod pool_factory {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/pool_factory.wasm");
}
mod comet {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/comet.wasm");
}
mod oracle {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/oracle.wasm");
}
mod dfx {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/defindex_vault.wasm");
}
mod dfx_factory {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/defindex_factory.wasm");
}
mod strategy {
    soroban_sdk::contractimport!(file = "../venue-defindex/tests/wasm/blend_strategy.wasm");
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

const UNIT: i128 = 10_000_000;
const VAULT_FEE_BPS: u32 = 1_000;
const NOW: u64 = 1_800_000_000;
const XLM_14: i128 = 25_000_000_000_000;
const USDC_14: i128 = 100_000_000_000_000;

const ROUTER: &[u8] = include_bytes!("../../venue-soroswap/testdata/router.wasm");
const FACTORY: &[u8] = include_bytes!("../../venue-soroswap/testdata/factory.wasm");
const PAIR: &[u8] = include_bytes!("../../venue-soroswap/testdata/pair.wasm");

#[contract]
struct FixtureReflector;
#[contracttype]
enum RKey {
    Price(Symbol),
}
#[contractimpl]
impl FixtureReflector {
    pub fn set(env: Env, asset: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&RKey::Price(asset), &PriceData { price, timestamp });
    }
    pub fn clear(env: Env, asset: Symbol) {
        env.storage().instance().remove(&RKey::Price(asset));
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(s) => env.storage().instance().get(&RKey::Price(s)),
            Asset::Stellar(_) => None,
        }
    }
}

#[contract]
struct FixtureChainlink;
#[contractimpl]
impl FixtureChainlink {
    pub fn set(env: Env, id: BytesN<32>, answer: i128, timestamp: u64) {
        let round = Round {
            answer: I256::from_i128(&env, answer),
            round_id: 1,
            timestamp,
        };
        env.storage().instance().set(&id, &round);
    }
    pub fn latest_round(env: Env, data_id: BytesN<32>, _decimals: u32) -> Round {
        env.storage().instance().get(&data_id).unwrap()
    }
}

fn hash_of(a: &Address) -> BytesN<32> {
    match a.executable() {
        Some(soroban_sdk::Executable::Wasm(h)) => h,
        other => panic!("{other:?}"),
    }
}

struct World {
    env: Env,
    usdc: Address,
    xlm: Address,
    df: Address,
    vault: Address,
    reflector: Address,
    member: Address,
    other: Address,
}

/// Two members put in 500 each; the agent spreads 600 over Blend, DeFindex and Soroswap.
fn world() -> World {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let e = &env;
    e.cost_estimate().budget().reset_unlimited();
    e.ledger().with_mut(|l| {
        l.timestamp = NOW;
        l.sequence_number = 1_000;
        l.min_temp_entry_ttl = 3_000_000;
        l.min_persistent_entry_ttl = 3_000_000;
        l.max_entry_ttl = 3_100_000;
    });
    e.mock_all_auths();
    let [admin, manager, agent, seeder, receiver, member, other] =
        core::array::from_fn(|_| Address::generate(e));
    let usdc = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let (pool, xlm, blnd) = blend(e, &usdc);

    // DeFindex: factory, one vault, one Blend strategy, seeded and invested.
    let vault_hash = e.deployer().upload_contract_wasm(dfx::WASM);
    let factory = e.register(
        dfx_factory::WASM,
        (admin.clone(), receiver, 2000u32, vault_hash.clone()),
    );
    let init: Vec<Val> = vec![
        e,
        pool.into_val(e),
        blnd.into_val(e),
        Address::generate(e).into_val(e),
        40i128.into_val(e),
        manager.into_val(e),
    ];
    let strategy = e.register(strategy::WASM, (usdc.clone(), init));
    let roles: Map<u32, Address> =
        Map::from_array(e, [0u32, 1, 2, 3].map(|r| (r, manager.clone())));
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
    StellarAssetClient::new(e, &usdc).mint(&seeder, &(100 * UNIT));
    let dv = dfx::Client::new(e, &df);
    dv.deposit(&vec![e, 100 * UNIT], &vec![e, 100 * UNIT], &seeder, &false);
    dv.rebalance(
        &manager,
        &vec![e, dfx::Instruction::Invest(strategy.clone(), 100 * UNIT)],
    );

    // Soroswap: a pool priced at the fixture feeds, one million USDC deep.
    let pair_hash = e.deployer().upload_contract_wasm(PAIR);
    let sfactory = e.register(FACTORY, ());
    let router = e.register(ROUTER, ());
    let call =
        |c: &Address, f: &str, a: Vec<Val>| e.invoke_contract::<Val>(c, &Symbol::new(e, f), a);
    call(
        &sfactory,
        "initialize",
        (admin.clone(), pair_hash.clone()).into_val(e),
    );
    call(&router, "initialize", (sfactory.clone(),).into_val(e));
    let lp = Address::generate(e);
    let (usdc_liq, xlm_liq) = (1_000_000 * UNIT, 4_000_000 * UNIT);
    StellarAssetClient::new(e, &usdc).mint(&lp, &usdc_liq);
    StellarAssetClient::new(e, &xlm).mint(&lp, &xlm_liq);
    call(
        &router,
        "add_liquidity",
        (
            usdc.clone(),
            xlm.clone(),
            usdc_liq,
            xlm_liq,
            0i128,
            0i128,
            lp,
            NOW + 100,
        )
            .into_val(e),
    );
    let pair: Address = e.invoke_contract(
        &router,
        &Symbol::new(e, "router_pair_for"),
        (usdc.clone(), xlm.clone()).into_val(e),
    );
    let reflector = e.register(FixtureReflector, ());
    let chainlink = e.register(FixtureChainlink, ());
    let (base_feed, receipt_feed) = (
        BytesN::from_array(e, &[1; 32]),
        BytesN::from_array(e, &[2; 32]),
    );
    let r = FixtureReflectorClient::new(e, &reflector);
    r.set(&Symbol::new(e, "XLM"), &XLM_14, &NOW);
    r.set(&Symbol::new(e, "USDC"), &USDC_14, &NOW);
    let c = FixtureChainlinkClient::new(e, &chainlink);
    c.set(&receipt_feed, &(XLM_14 * 10_000), &NOW);
    c.set(&base_feed, &(USDC_14 * 10_000), &NOW);
    let cfg = Config {
        router: router.clone(),
        router_hash: hash_of(&router),
        factory: sfactory.clone(),
        factory_hash: hash_of(&sfactory),
        pair: pair.clone(),
        pair_hash,
        reflector: reflector.clone(),
        reflector_hash: hash_of(&reflector),
        reflector_base: Symbol::new(e, "USDC"),
        reflector_receipt: Symbol::new(e, "XLM"),
        reflector_max_age: 900,
        chainlink: chainlink.clone(),
        chainlink_hash: hash_of(&chainlink),
        chainlink_base: base_feed,
        chainlink_receipt: receipt_feed,
        chainlink_max_age: 90_000,
        max_divergence_bps: 200,
        max_slippage_bps: 100,
    };

    // Sync.
    let [mandate, authority, vault] = core::array::from_fn(|_| Address::generate(e));
    let mut sorted = [member.clone(), other.clone()];
    sorted.sort();
    let members = vec![e, sorted[0].clone(), sorted[1].clone()];
    let group = BytesN::from_array(e, &[7; 32]);
    e.register_at(
        &mandate,
        Mandate,
        (
            group.clone(),
            vault.clone(),
            authority.clone(),
            usdc.clone(),
            members.clone(),
        ),
    );
    e.register_at(&authority, Authority, (mandate.clone(), vault.clone()));
    e.register_at(
        &vault,
        GroupVault,
        (
            mandate.clone(),
            authority.clone(),
            usdc.clone(),
            5u32,
            10_000i128,
        ),
    );
    let dfx_venue = e.register(
        DeFindexVenue,
        (
            vault.clone(),
            usdc.clone(),
            df.clone(),
            strategy.clone(),
            pool.clone(),
            vault_hash,
            e.deployer().upload_contract_wasm(strategy::WASM),
            e.deployer().upload_contract_wasm(pool::WASM),
        ),
    );
    let spot = e.register(
        SoroswapVenue,
        (vault.clone(), usdc.clone(), xlm.clone(), cfg),
    );

    let mut rules = [pool.clone(), dfx_venue.clone(), spot.clone()];
    rules.sort();
    let mut list = Vec::new(e);
    for p in rules {
        list.push_back(PoolRule {
            wasm_hash: hash_of(&p),
            pool: p,
            max_exposure_bps: 9_000,
        });
    }
    let params = MandateParams {
        version: 1,
        group_id: group,
        network_id: e.ledger().network_id(),
        vault: vault.clone(),
        authority: authority.clone(),
        asset: usdc.clone(),
        members: members.clone(),
        pools: list,
        debt: Debt(None),
        min_liquid_bps: 1_000,
        max_action: 1_000 * UNIT,
        max_period_spend: 1_000 * UNIT,
        period_secs: 86_400,
        agent_budget: 1_000 * UNIT,
        agent: agent.clone(),
        agent_expires_at: NOW + 500_000,
        oracle_max_age: 3_600,
        oracle_max_dev_bps: 500,
        approval_deadline: NOW + 10_000,
        expires_at: NOW + 1_000_000,
        terms_hash: BytesN::from_array(e, &[9; 32]),
    };
    let m = MandateClient::new(e, &mandate);
    let hash = m.propose(&sorted[0], &params);
    for x in sorted.iter() {
        m.approve(x, &hash);
    }
    m.activate(&hash);
    let v = GroupVaultClient::new(e, &vault);
    for (i, who) in [&member, &other].into_iter().enumerate() {
        StellarAssetClient::new(e, &usdc).mint(who, &(500 * UNIT));
        let val = v.valuation();
        let quote = NavQuote {
            ledger: val.ledger,
            total_shares: val.total_shares,
            liabilities: val.debt,
        };
        v.deposit(
            who,
            &(500 * UNIT),
            &10_000,
            &BytesN::from_array(e, &[i as u8 + 1; 32]),
            &hash,
            &(NOW + 100),
            &quote,
        );
    }
    let root = AuthorityClient::new(e, &authority).open_root(&agent);
    for (n, (act, at)) in [
        (action::SUPPLY, &pool),
        (action::ENTER, &dfx_venue),
        (action::ENTER, &spot),
    ]
    .into_iter()
    .enumerate()
    {
        v.execute(&Ticket {
            agent: agent.clone(),
            lease: root,
            action: act,
            pool: at.clone(),
            asset: usdc.clone(),
            amount: 200 * UNIT,
            min_effect: 0,
            nonce: BytesN::from_array(e, &[n as u8 + 1; 32]),
            deadline: NOW + 100,
            mandate_hash: hash.clone(),
            epoch: 1,
            snapshot_hash: BytesN::from_array(e, &[1; 32]),
            plan_hash: BytesN::from_array(e, &[2; 32]),
        });
    }
    // From here on nothing is mocked.
    e.set_auths(&[]);
    World {
        env,
        usdc,
        xlm,
        df,
        vault,
        reflector,
        member,
        other,
    }
}

#[test]
fn upstream_in_kind_exit_with_every_price_feed_dead() {
    let w = world();
    let e = &w.env;
    let v = GroupVaultClient::new(e, &w.vault);
    let bal = |t: &Address, who: &Address| TokenClient::new(e, t).balance(who);
    let held = [bal(&w.df, &w.vault), bal(&w.xlm, &w.vault)];
    assert!(held[0] > 0 && held[1] > 0);
    let nav = v.valuation().nav;

    // Three days on, and Reflector has nothing to say at all.
    e.ledger().with_mut(|l| {
        l.timestamp += 3 * 86_400;
        l.sequence_number += 3 * 17_280;
    });
    let r = FixtureReflectorClient::new(e, &w.reflector);
    r.clear(&Symbol::new(e, "XLM"));
    r.clear(&Symbol::new(e, "USDC"));
    assert!(v.try_valuation().is_err(), "the vault cannot price itself");

    let shares = v.shares(&w.member);
    let want = |i: usize, t: &Address| ReceiptAmount {
        receipt: t.clone(),
        amount: held[i] / 2,
    };
    // The vault tracks venues in the order they were opened.
    let wants = vec![e, want(0, &w.df), want(1, &w.xlm)];
    let none: Vec<Address> = vec![e];
    // 400 idle plus 200 in Blend, half each, plus at most a little interest.
    let min_base = 300 * UNIT - 10;
    e.mock_auths(&[MockAuth {
        address: &w.member,
        invoke: &MockAuthInvoke {
            contract: &w.vault,
            fn_name: "redeem_in_kind",
            args: (
                w.member.clone(),
                shares,
                min_base,
                wants.clone(),
                none.clone(),
            )
                .into_val(e),
            sub_invokes: &[],
        },
    }]);
    let out = v.redeem_in_kind(&w.member, &shares, &min_base, &wants, &none);
    let res = e.cost_estimate().resources();
    println!(
        "redeem_in_kind base {} receipts {:?} instructions {} memory {}",
        out.base,
        [held[0] / 2, held[1] / 2],
        res.instructions,
        res.mem_bytes
    );

    assert!(
        out.base >= min_base && out.base < 301 * UNIT,
        "{}",
        out.base
    );
    assert_eq!(bal(&w.usdc, &w.member), out.base);
    assert_eq!(bal(&w.df, &w.member), held[0] / 2);
    assert_eq!(bal(&w.xlm, &w.member), held[1] / 2);
    assert_eq!(bal(&w.df, &w.vault), held[0] - held[0] / 2);
    assert_eq!(bal(&w.xlm, &w.vault), held[1] - held[1] / 2);
    assert_eq!((v.shares(&w.member), v.shares(&w.other)), (0, shares));

    // The DeFindex shares are the member's own: they redeem at DeFindex without Sync.
    let dv = dfx::Client::new(e, &w.df);
    let mine = held[0] / 2;
    e.mock_auths(&[MockAuth {
        address: &w.member,
        invoke: &MockAuthInvoke {
            contract: &w.df,
            fn_name: "withdraw",
            args: (mine, vec![e, 0i128], w.member.clone()).into_val(e),
            sub_invokes: &[],
        },
    }]);
    dv.withdraw(&mine, &vec![e, 0i128], &w.member);
    let total = bal(&w.usdc, &w.member) + bal(&w.xlm, &w.member) / 4;
    // Half of what the vault was worth, less at most the Soroswap fee already paid on entry.
    assert!((total - nav / 2).abs() < UNIT, "{total} {nav}");

    // The member who stays can do the same.
    let rest = v.shares(&w.other);
    let wants = vec![
        e,
        ReceiptAmount {
            receipt: w.df.clone(),
            amount: held[0] - held[0] / 2,
        },
        ReceiptAmount {
            receipt: w.xlm.clone(),
            amount: held[1] - held[1] / 2,
        },
    ];
    e.mock_auths(&[MockAuth {
        address: &w.other,
        invoke: &MockAuthInvoke {
            contract: &w.vault,
            fn_name: "redeem_in_kind",
            args: (w.other.clone(), rest, 0i128, wants.clone(), none.clone()).into_val(e),
            sub_invokes: &[],
        },
    }]);
    v.redeem_in_kind(&w.other, &rest, &0, &wants, &none);
    assert_eq!(
        (
            bal(&w.usdc, &w.vault),
            bal(&w.df, &w.vault),
            bal(&w.xlm, &w.vault)
        ),
        (0, 0, 0)
    );
}
