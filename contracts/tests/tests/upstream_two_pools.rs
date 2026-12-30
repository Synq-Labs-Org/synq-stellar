//! LOCAL_UPSTREAM: a group with its money in two pools of the pinned upstream Blend v2 WASM, one of which goes
//! bad: frozen, out of cash, priced wrongly, or saying a rate that is not true. Every member still leaves with
//! the rest. And Sync's own test pool as it is made: the same WASM, reading `test-oracle`.
//! `cargo test -p sync-tests --features upstream --test upstream_two_pools` (fetch the WASM first).

#![allow(dead_code)]

mod asset_world;
mod upstream_pools;

use asset_common::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{symbol_short, token::StellarAssetClient, vec, Address, Env, Vec};
use sync_asset_vault::Leg;
use sync_group_vault::blend::{PoolClient, Request};
use sync_test_oracle::{Asset, TestOracle, TestOracleClient, MAX_AGE_SECS};
use sync_tests::UNIT;

use asset_world::*;
use upstream_pools::{deploy_pools, deploy_priced, oracle, pool};

const A: &str = "a";
const B: &str = "b";
const HALF: u32 = 4_500;
const OWN: i128 = 500 * UNIT;

fn blend(e: &Env, usdc: &Address, xlm: &Address, count: u32) -> std::vec::Vec<Address> {
    deploy_pools(e, &Address::generate(e), usdc, xlm, count).0
}

/// A dollar group of alice and bob, 500 each, with 450 lent in each of two pools and 100 in cash.
fn lent() -> World {
    let mut s = Setup::new(mode::USDC_ONLY);
    s.wasm = true;
    s.deploy = Some(blend);
    s.pools = [A, B].map(|n| (n.to_string(), USDC)).to_vec();
    let mut terms = Terms::new(mode::USDC_ONLY);
    terms.max_exposure_bps = HALF;
    let w = World::active(&s, &terms);
    for who in ["alice", "bob"] {
        w.deposit(who, USDC, OWN).unwrap();
    }
    for name in [A, B] {
        assert_eq!(agent(&w, action::SUPPLY, name, 450 * UNIT), Ok(450 * UNIT));
    }
    w
}

fn agent(w: &World, act: u32, name: &str, amount: i128) -> Result<i128, &'static str> {
    w.exec(&w.ticket(act, &w.pools[name], USDC, amount))
}

fn at<'a>(w: &'a World, name: &str) -> pool::Client<'a> {
    pool::Client::new(&w.env, &w.pools[name])
}

fn submit(w: &World, name: &str, who: &str, kind: u32, asset: u32, amount: i128) -> bool {
    let from = w.addr(who);
    let request = Request {
        request_type: kind,
        address: w.token(asset),
        amount,
    };
    PoolClient::new(&w.env, &w.pools[name])
        .try_submit(&from, &from, &from, &vec![&w.env, request])
        .is_ok()
}

/// What a member got out, the named pool's part given up where `give_up` says so.
fn leave(w: &World, who: &str, give_up: Option<&str>) -> Result<i128, &'static str> {
    let member = w.addr(who);
    let before = w.balance(USDC, &member);
    let shares = w.v().shares(&member);
    let mut forfeit = Vec::new(&w.env);
    if let Some(name) = give_up {
        forfeit.push_back(Leg::Pool(w.pools[name].clone(), USDC));
    }
    outcome(
        w.v()
            .try_redeem_in_kind(&member, &shares, &0, &0, &forfeit, &w.key()),
    )?;
    Ok(w.balance(USDC, &member) - before)
}

/// Within the pool's rounding.
fn near(got: i128, want: i128) {
    assert!((got - want).abs() <= 10, "{got} {want}");
}

#[test]
fn one_pool_frozen_takes_nothing_new_and_everybody_leaves_with_all() {
    let w = lent();
    at(&w, A).set_status(&4);
    // Taken out by the agent while frozen, and nothing goes back in.
    assert_eq!(agent(&w, action::WITHDRAW, A, 200 * UNIT), Ok(200 * UNIT));
    assert!(agent(&w, action::SUPPLY, A, 100 * UNIT).is_err());
    for who in ["alice", "bob"] {
        near(leave(&w, who, None).unwrap(), OWN);
    }
    assert_eq!(w.v().book().total_shares, 0);
}

#[test]
fn one_pool_with_no_cash_holds_back_only_its_own_part() {
    let w = lent();
    // A stranger borrows all the pool lets out: 95% of what was put in.
    w.mint(XLM, &w.addr("borrower"), 100_000 * UNIT);
    assert!(submit(&w, A, "borrower", 2, XLM, 100_000 * UNIT));
    assert!(submit(&w, A, "borrower", 4, USDC, 427 * UNIT));
    // Alice's half of it is more than what is left there.
    assert_eq!(leave(&w, "alice", None), Err("InsufficientLiquidity"));
    // She gives that part up and takes the rest; the agent can still bring the other pool home for Bob.
    near(leave(&w, "alice", Some(A)).unwrap(), 50 * UNIT + 225 * UNIT);
    assert_eq!(agent(&w, action::WITHDRAW, B, 200 * UNIT), Ok(200 * UNIT));
    // Bob keeps his claim on the stuck pool, and takes the rest when the loan is paid back.
    assert_eq!(leave(&w, "bob", None), Err("InsufficientLiquidity"));
    assert!(submit(&w, A, "borrower", 5, USDC, 427 * UNIT));
    // His own 500, and what Alice left behind in the pool she gave up.
    near(leave(&w, "bob", None).unwrap(), OWN + 225 * UNIT);
}

#[test]
fn wrong_stale_or_missing_prices_stop_no_exit() {
    let w = lent();
    let source = at(&w, A).get_config().oracle;
    let prices = oracle::Client::new(&w.env, &source);
    // The dollar is said to be worth nothing much, the other coin a fortune, and then nothing at all is said.
    prices.set_price(&vec![&w.env, 1, 1_000_000_0000000], &w.now());
    near(leave(&w, "alice", None).unwrap(), OWN);
    w.at(w.now() + 30 * 86_400);
    assert_eq!(agent(&w, action::WITHDRAW, A, 100 * UNIT), Ok(100 * UNIT));
    near(leave(&w, "bob", None).unwrap(), OWN);
}

#[test]
fn a_pool_that_lies_about_its_rate_costs_only_its_own_part() {
    let w = lent();
    let usdc = w.token(USDC);
    // The real code over a falsified record: every share of the pool is said to be worth a thousand.
    let mut data = at(&w, A).get_reserve(&usdc).data;
    data.b_rate *= 1_000;
    w.env.as_contract(&w.pools[A], || {
        w.env
            .storage()
            .persistent()
            .set(&PoolKey::ResData(usdc.clone()), &data);
    });
    assert!(w.v().valuation().0 > 400_000 * UNIT);
    // The vault believes it and the pool cannot pay it: nothing is taken and nothing is lost.
    assert_eq!(leave(&w, "alice", None), Err("InsufficientLiquidity"));
    assert_eq!(w.v().shares(&w.addr("alice")), OWN);
    near(leave(&w, "alice", Some(A)).unwrap(), 50 * UNIT + 225 * UNIT);
    near(leave(&w, "bob", Some(A)).unwrap(), 50 * UNIT + 225 * UNIT);
}

/// The pool's own storage key, for the one record the test above falsifies.
#[soroban_sdk::contracttype]
#[derive(Clone)]
pub enum PoolKey {
    ResConfig(Address),
    ResInit(Address),
    ResData(Address),
}

#[test]
fn our_own_pool_reads_the_test_oracle_and_without_a_backstop_lends_to_nobody() {
    for backed in [false, true] {
        let e = Env::default();
        e.cost_estimate().budget().reset_unlimited();
        e.mock_all_auths();
        e.ledger().with_mut(|l| {
            l.timestamp = NOW;
            l.min_persistent_entry_ttl = 500_000;
            l.min_temp_entry_ttl = 1_000_000;
            l.max_entry_ttl = 3_000_000;
        });
        let sac = || {
            e.register_stellar_asset_contract_v2(Address::generate(&e))
                .address()
        };
        let (usdc, xlm) = (sac(), sac());
        let feed = e.register(Reflector, ());
        let reflector = ReflectorClient::new(&e, &feed);
        let dollar = symbol_short!("USDC");
        for s in [&dollar, &symbol_short!("XLM")] {
            reflector.set(s, &100_000_000_000_000, &NOW);
        }
        let source = e.register(
            TestOracle,
            (
                feed.clone(),
                vec![
                    &e,
                    (usdc.clone(), dollar.clone()),
                    (xlm.clone(), symbol_short!("XLM")),
                ],
            ),
        );
        let admin = Address::generate(&e);
        let (pools, _) = deploy_priced(&e, &admin, &usdc, &xlm, 1, Some(source.clone()), backed);
        let p = pool::Client::new(&e, &pools[0]);
        let (lender, borrower) = (Address::generate(&e), Address::generate(&e));
        StellarAssetClient::new(&e, &usdc).mint(&lender, &OWN);
        StellarAssetClient::new(&e, &xlm).mint(&borrower, &(10 * OWN));
        let send = |who: &Address, kind: u32, token: &Address, amount: i128| {
            let request = Request {
                request_type: kind,
                address: token.clone(),
                amount,
            };
            PoolClient::new(&e, &pools[0])
                .try_submit(who, who, who, &vec![&e, request])
                .is_ok()
        };
        assert!(send(&lender, 0, &usdc, OWN));
        assert!(send(&borrower, 2, &xlm, 10 * OWN));
        assert_eq!(send(&borrower, 4, &usdc, OWN / 2), backed);
        assert_eq!(p.get_config().status, if backed { 1 } else { 3 });
        // An old price: nobody borrows, and supply still goes in and comes out.
        e.ledger().with_mut(|l| l.timestamp = NOW + MAX_AGE_SECS + 1);
        assert_eq!(
            TestOracleClient::new(&e, &source).lastprice(&Asset::Stellar(usdc.clone())),
            None
        );
        assert!(!send(&borrower, 4, &usdc, UNIT));
        assert!(send(&lender, 1, &usdc, UNIT));
    }
}
