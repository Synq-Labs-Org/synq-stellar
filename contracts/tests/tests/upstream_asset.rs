//! LOCAL_UPSTREAM: the release build of the asset-* mandate, vault and authority against the pinned upstream
//! Blend v2 WASM (hashes equal to testnet) and real Stellar Asset Contracts, in the local host. The price
//! feeds are fixtures: the repository holds no Reflector or Chainlink WASM. Run `stellar contract build` and
//! tests/wasm/fetch-wasm.sh first, then `cargo test -p sync-tests --features upstream --test upstream_asset`.

#![allow(dead_code)]

mod asset_largest;
mod asset_world;
mod upstream_asset_rows;
mod upstream_pools;

use asset_common::*;
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{vec, Address, Env, Vec};
use sync_asset_vault::Leg;
use sync_group_vault::blend::{PoolClient, Request};
use sync_tests::UNIT;

use asset_world::*;
use upstream_pools::{deploy_pools, oracle, pool};

const PRICE: i128 = 2_500_000;

fn blend(e: &Env, usdc: &Address, xlm: &Address, count: u32) -> std::vec::Vec<Address> {
    deploy_pools(e, &Address::generate(e), usdc, xlm, count).0
}

fn setup(mode_: u32) -> Setup {
    let mut s = Setup::new(mode_);
    s.wasm = true;
    s.deploy = Some(blend);
    // One pool with both reserves, as the testnet pool has.
    s.pools = [USDC, XLM]
        .into_iter()
        .filter(|a| mode::allows(mode_, *a))
        .map(|a| ("p".to_string(), a))
        .collect();
    s
}

fn submit(w: &World, pool: &str, who: &str, kind: u32, asset: u32, amount: i128) {
    let from = w.addr(who);
    let request = Request {
        request_type: kind,
        address: w.token(asset),
        amount,
    };
    PoolClient::new(&w.env, &w.pools[pool]).submit(&from, &from, &from, &vec![&w.env, request]);
}

/// A third party borrows `amount` of `asset` against plenty of the other one.
fn borrow(w: &World, pool: &str, asset: u32, amount: i128) {
    let who = format!("borrower-{pool}-{asset}");
    let collateral = amount * 10 + 1_000 * UNIT;
    w.mint(1 - asset, &w.addr(&who), collateral);
    submit(w, pool, &who, 2, 1 - asset, collateral);
    submit(w, pool, &who, 4, asset, amount);
}

fn repay(w: &World, pool: &str, asset: u32) {
    let who = format!("borrower-{pool}-{asset}");
    w.mint(asset, &w.addr(&who), 100_000 * UNIT);
    // More than is owed: the pool returns the rest.
    submit(w, pool, &who, 5, asset, 100_000 * UNIT);
}

fn advance(w: &World, seconds: u64) {
    w.at(w.now() + seconds);
    w.feeds(PRICE, PRICE, 60, 600);
    let at = PoolClient::new(&w.env, &w.pools["p"]);
    let feed = pool::Client::new(&w.env, &at.address).get_config().oracle;
    oracle::Client::new(&w.env, &feed).set_price(&vec![&w.env, 1_0000000, 1_0000000], &w.now());
}

/// What the vault's supply of one asset is worth in the pool now, rounded down.
fn position(w: &World, asset: u32) -> i128 {
    let c = PoolClient::new(&w.env, &w.pools["p"]);
    let b = c.get_positions(&w.vault).supply;
    let reserve = c.get_reserve(&w.token(asset));
    b.get(reserve.config.index).unwrap_or(0) * reserve.data.b_rate / 1_000_000_000_000
}

fn agent(w: &World, act: u32, asset: u32, amount: i128) -> Result<i128, &'static str> {
    w.exec(&w.ticket(act, &w.pools["p"], asset, amount))
}

#[test]
fn both_reserves_supply_earn_withdraw_and_pay_exits() {
    let w = World::active(&setup(mode::MIXED), &Terms::new(mode::MIXED));
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    w.ratio("bob", 500 * UNIT, 2_000 * UNIT).unwrap();
    assert_eq!(
        agent(&w, action::SUPPLY, USDC, 1_000 * UNIT),
        Ok(1_000 * UNIT)
    );
    assert_eq!(
        agent(&w, action::SUPPLY, XLM, 4_000 * UNIT),
        Ok(4_000 * UNIT)
    );
    borrow(&w, "p", USDC, 500 * UNIT);
    borrow(&w, "p", XLM, 2_000 * UNIT);
    advance(&w, 30 * 86_400 + 1_234);
    let v = w.v().valuation();
    assert!(v.0 > 1_500 * UNIT && v.1 > 6_000 * UNIT, "{v:?}");

    // Partial withdrawals pay the exact amount at an uneven rate.
    for asset in [USDC, XLM] {
        let amount = 100 * UNIT + 1;
        let cash = w.balance(asset, &w.vault);
        assert_eq!(agent(&w, action::WITHDRAW, asset, amount), Ok(amount));
        assert_eq!(w.balance(asset, &w.vault), cash + amount);
    }
    // Bob leaves with his part of the interest, from cash and the pool.
    let (usdc, xlm) = w.exit("bob", w.v().shares(&w.addr("bob"))).unwrap();
    assert!(usdc > 500 * UNIT && xlm > 2_000 * UNIT, "{usdc} {xlm}");

    // With the loans repaid the agent takes each whole position back.
    repay(&w, "p", USDC);
    repay(&w, "p", XLM);
    for asset in [USDC, XLM] {
        let all = position(&w, asset);
        assert_eq!(agent(&w, action::WITHDRAW, asset, all), Ok(all));
        assert!(position(&w, asset) <= 1, "{}", position(&w, asset));
    }
    let shares = w.v().shares(&w.addr("alice"));
    let (usdc, xlm) = w.exit("alice", shares).unwrap();
    assert!(usdc > 1_000 * UNIT && xlm > 4_000 * UNIT);
    assert_eq!(w.v().book().total_shares, 0);
}

#[test]
fn a_pool_short_of_cash_pays_what_it_can_and_the_rest_later() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 600 * UNIT).unwrap();
    w.deposit("bob", USDC, 400 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    borrow(&w, "p", USDC, 750 * UNIT);
    advance(&w, 3 * 86_400 + 1_234);
    let (alice, bob) = (w.addr("alice"), w.addr("bob"));

    // Alice's claim is more than the cash, and the pool cannot pay her slice: refused, nothing taken.
    assert_eq!(w.exit("alice", 600 * UNIT), Err("InsufficientLiquidity"));
    assert_eq!(w.v().shares(&alice), 600 * UNIT);
    // A claim the cash covers is paid from cash, in full.
    let (got, _) = w.exit("bob", 100 * UNIT).unwrap();
    assert!(got > 100 * UNIT);

    let id = w.key();
    w.v()
        .request_redeem(&alice, &(600 * UNIT), &0, &0, &(w.now() + 20 * 86_400), &id);
    let first = w.v().unwind_for_exit(&alice, &id, &w.pools["p"], &USDC);
    assert!(first > 0 && first < 400 * UNIT, "{first}");
    // The vault asked for the most the pool's rules allow: nothing is left to take.
    assert_eq!(
        outcome(w.v().try_unwind_for_exit(&alice, &id, &w.pools["p"], &USDC)),
        Err("InsufficientLiquidity")
    );
    repay(&w, "p", USDC);
    w.v().unwind_for_exit(&alice, &id, &w.pools["p"], &USDC);
    let (paid, _) = w.v().process_redemption(&alice, &id);
    assert!(paid > 600 * UNIT, "{paid}");
    // Bob keeps his interest too.
    let (rest, _) = w.exit("bob", w.v().shares(&bob)).unwrap();
    assert!(rest > 300 * UNIT, "{rest}");
    assert_eq!(w.v().book().total_shares, 0);
}

#[test]
fn a_member_can_forfeit_a_stuck_position_and_keep_the_cash() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    borrow(&w, "p", USDC, 750 * UNIT);
    let forfeit = Vec::from_array(&w.env, [Leg::Pool(w.pools["p"].clone(), USDC)]);
    let got = w.v().redeem_in_kind(
        &w.addr("alice"),
        &(1_000 * UNIT),
        &0,
        &0,
        &forfeit,
        &w.key(),
    );
    assert_eq!(got, (200 * UNIT, 0));
}

#[test]
fn a_former_holder_is_paid_out_of_a_real_position() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 600 * UNIT).unwrap();
    w.deposit("dave", USDC, 400 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 700 * UNIT).unwrap();
    borrow(&w, "p", USDC, 450 * UNIT);
    let mut t = Terms::new(mode::USDC_ONLY);
    t.members = ["alice", "bob", "carol"].map(String::from).to_vec();
    let approve = |name: &str, who: &[&str]| {
        w.propose("alice", name, &t, w.now() + 20 * 86_400).unwrap();
        for m in who {
            w.m().approve(&w.addr(m), &w.hash(name));
        }
    };
    approve("mandate-2", &["alice", "bob", "carol", "dave"]);
    w.m().activate(&w.hash("mandate-2"));
    approve("mandate-3", &["alice", "bob", "carol"]);
    advance(&w, 7 * 86_400);
    w.m().activate(&w.hash("mandate-3"));
    advance(&w, 7 * 86_400);

    // Her slice of the position is more than the pool holds: nothing is paid in part.
    let (alice, dave) = (w.addr("alice"), w.addr("dave"));
    assert_eq!(
        outcome(w.v().try_pay_out_former(&alice, &dave)),
        Err("InsufficientLiquidity")
    );
    assert_eq!(w.v().shares(&dave), 400 * UNIT);
    repay(&w, "p", USDC);
    let lent = position(&w, USDC);
    let before = w.balance(USDC, &dave);
    let (got, _) = w.v().pay_out_former(&alice, &dave);
    assert_eq!(w.balance(USDC, &dave), before + got);
    assert!(got > 400 * UNIT, "{got}");
    assert!(position(&w, USDC) < lent);
    assert_eq!(w.v().shares(&dave), 0);
}

#[test]
fn every_call_of_the_largest_group_fits_one_transaction_with_real_pools() {
    let mut s = setup(mode::MIXED);
    s.pools = [("a", USDC), ("b", USDC), ("c", XLM), ("d", XLM)]
        .map(|(n, a)| (n.to_string(), a))
        .to_vec();
    asset_largest::every_call(s, |w, pool, asset| {
        borrow(w, pool, asset, w.v().valuation().0 / 100);
    });
}
