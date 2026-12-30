//! A one-coin vault (mode 0) whose first coin slot, named `usdc` in the contract, holds a third coin: a
//! euro. The contract is unchanged. Also what happens to each member when that coin's issuer freezes the
//! vault or takes money back. Fixture pool and tokens; not chain evidence.

use asset_common::*;
use soroban_sdk::testutils::{Address as _, IssuerFlags, Ledger as _};
use soroban_sdk::{token, vec, Address, Env};
use sync_asset_vault::Leg;
use sync_tests::{FixtureOracle, UNIT};

use crate::asset_world::*;

/// The index of the coin in the vault's first slot.
const EURO: u32 = USDC;

fn coin(env: &Env, clawback: bool) -> Address {
    let sac = env.register_stellar_asset_contract_v2(Address::generate(env));
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    if clawback {
        sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    }
    sac.address()
}

/// A mode 0 group on its own euro coin, with rules in force and no second coin anywhere near it.
fn group(clawback: bool) -> World {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    // The network id must be set before the coins are made, so their addresses are the test network's.
    env.ledger().with_mut(|l| l.network_id = TESTNET);
    env.mock_all_auths();
    let mut setup = Setup::new(mode::USDC_ONLY);
    let (euro, other) = (coin(&env, clawback), coin(&env, false));
    setup.host = Some((env, euro, other));
    World::active(&setup, &Terms::new(mode::USDC_ONLY))
}

fn euro(w: &World) -> token::StellarAssetClient<'_> {
    token::StellarAssetClient::new(&w.env, &w.usdc)
}

/// Alice and bob each hold 100, 120 of the 200 lent out.
fn lent(clawback: bool) -> World {
    let w = group(clawback);
    w.deposit("alice", EURO, 100 * UNIT).unwrap();
    w.deposit("bob", EURO, 100 * UNIT).unwrap();
    w.supply("p", EURO, 120 * UNIT).unwrap();
    w
}

fn held(w: &World, who: &str) -> i128 {
    w.balance(EURO, &w.addr(who))
}

#[test]
fn a_third_coin_goes_through_the_whole_life_of_a_group() {
    let w = group(false);
    assert_eq!(w.v().config().usdc, w.usdc);
    assert_eq!(w.m().active().unwrap().params.version, 1);
    for m in MEMBERS {
        w.deposit(m, EURO, 100 * UNIT).unwrap();
    }
    // The second slot is closed in mode 0, whatever coin it names.
    assert_eq!(w.deposit("alice", XLM, UNIT), Err("BadAsset"));
    assert_eq!(w.v().book().free.get_unchecked(1), 0);

    // Lending, and bringing some back.
    w.supply("p", EURO, 300 * UNIT).unwrap();
    let back = w.ticket(action::WITHDRAW, &w.pools["p"], EURO, 50 * UNIT);
    assert_eq!(w.exec(&back), Ok(50 * UNIT));

    // An expense to the fixed payee, in the group's coin.
    let spend = w.ticket(action::EXPENSE, &w.addr("payee"), EURO, 4 * UNIT);
    assert_eq!(w.exec(&spend), Ok(4 * UNIT));
    assert_eq!(held(&w, "payee"), 4 * UNIT);

    // Normal exit: a quarter of what is left, 396 / 4.
    assert_eq!(w.exit("alice", 100 * UNIT), Ok((99 * UNIT, 0)));
    assert_eq!(held(&w, "alice"), RICH - UNIT);

    // Queued exit: most of the cash is lent, so the member takes theirs out of the pool, then anyone pays.
    w.supply("p", EURO, 45 * UNIT).unwrap();
    let bob = w.addr("bob");
    let id = w.key();
    w.v()
        .request_redeem(&bob, &(100 * UNIT), &(99 * UNIT), &0, &(w.now() + 100), &id);
    let pool = w.pools["p"].clone();
    let claim = w.v().preview_redeem(&(100 * UNIT)).0;
    assert!(w.v().try_process_redemption(&bob, &id).is_err());
    w.v().unwind_for_exit(&bob, &id, &pool, &EURO);
    let (paid, other) = w.v().process_redemption(&bob, &id);
    assert_eq!((paid, other), (claim, 0));

    // Former member payout. Dave signs the rules that drop him, as a holder must; he does not sign the
    // next ones, which pass without him after seven days, and seven days later he can be paid out.
    let mut t = Terms::new(mode::USDC_ONLY);
    t.members.retain(|m| m != "dave");
    w.propose("alice", "two", &t, w.now() + 10 * 86_400).unwrap();
    for m in MEMBERS {
        w.m().approve(&w.addr(m), &w.hash("two"));
    }
    w.m().activate(&w.hash("two"));
    w.propose("alice", "three", &t, w.now() + 10 * 86_400).unwrap();
    for m in &t.members {
        w.m().approve(&w.addr(m), &w.hash("three"));
    }
    w.at(w.now() + 7 * 86_400);
    w.m().activate(&w.hash("three"));
    w.at(w.now() + 7 * 86_400);
    let (carol, dave) = (w.addr("carol"), w.addr("dave"));
    let before = held(&w, "dave");
    let paid = w.v().pay_out_former(&carol, &dave);
    assert_eq!(held(&w, "dave"), before + paid.0);
    assert!(paid.0 > 98 * UNIT);
    assert_eq!(w.v().shares(&dave), 0);

    // Exit with a dead pool: the pool traps, and the last holder gives up that leg by name.
    let left = w.v().shares(&carol);
    let cash = w.v().book().free.get_unchecked(0);
    w.break_reserve("p", EURO);
    w.env.register_at(&w.mandate, FixtureOracle, ());
    assert_eq!(w.exit("carol", left), Err("trap"));
    let forfeit = vec![&w.env, Leg::Pool(pool, EURO)];
    let out = w
        .v()
        .redeem_in_kind(&carol, &left, &0, &0, &forfeit, &w.key());
    assert_eq!(out, (cash, 0));
    assert_eq!(w.v().book().total_shares, 0);
}

#[test]
fn a_frozen_vault_holds_everyone_until_the_issuer_lets_go() {
    let w = lent(false);
    let (alice, bob) = (w.addr("alice"), w.addr("bob"));
    let id = w.key();
    w.v()
        .request_redeem(&bob, &(100 * UNIT), &0, &0, &(w.now() + 1_000), &id);
    euro(&w).set_authorized(&w.vault, &false);

    // Nothing moves in or out: not cash, not the pool's money, not a queued payment.
    assert_eq!(w.deposit("carol", EURO, UNIT), Err("token"));
    assert!(w.exit("alice", 100 * UNIT).is_err());
    assert!(w.exit("alice", 10 * UNIT).is_err());
    assert!(w.v().try_process_redemption(&bob, &id).is_err());
    assert!(w.v().try_unwind_for_exit(&bob, &id, &w.pools["p"], &EURO).is_err());
    let back = w.ticket(action::WITHDRAW, &w.pools["p"], EURO, 10 * UNIT);
    assert!(w.exec(&back).is_err());
    // Giving a leg up does not help: what is left is in the frozen vault too.
    let forfeit = vec![&w.env, Leg::Pool(w.pools["p"].clone(), EURO)];
    assert!(w
        .v()
        .try_redeem_in_kind(&alice, &(100 * UNIT), &0, &0, &forfeit, &w.key())
        .is_err());

    // Nobody lost a share, and everything works again afterwards.
    assert_eq!((w.v().shares(&alice), w.v().shares(&bob)), (100 * UNIT, 100 * UNIT));
    euro(&w).set_authorized(&w.vault, &true);
    assert_eq!(w.exit("alice", 100 * UNIT), Ok((100 * UNIT, 0)));
}

#[test]
fn a_frozen_member_waits_alone_and_the_others_leave() {
    let w = lent(false);
    let alice = w.addr("alice");
    euro(&w).set_authorized(&alice, &false);
    assert!(w.exit("alice", 100 * UNIT).is_err());
    assert_eq!(w.exit("bob", 100 * UNIT), Ok((100 * UNIT, 0)));
    assert_eq!(w.v().shares(&alice), 100 * UNIT);
    euro(&w).set_authorized(&alice, &true);
    assert_eq!(w.exit("alice", 100 * UNIT), Ok((100 * UNIT, 0)));
}

#[test]
fn money_taken_back_from_the_vault_is_lost_by_every_holder_alike() {
    let w = lent(true);
    // 80 is cash and 120 lent. The issuer takes 50 of the cash.
    euro(&w).clawback(&w.vault, &(50 * UNIT));
    assert_eq!(w.exit("alice", 100 * UNIT), Ok((75 * UNIT, 0)));
    assert_eq!(w.exit("bob", 100 * UNIT), Ok((75 * UNIT, 0)));
}

#[test]
fn a_take_back_of_all_cash_leaves_what_is_lent_and_voids_earmarks() {
    let w = lent(true);
    let bob = w.addr("bob");
    let id = w.key();
    w.v()
        .request_redeem(&bob, &(100 * UNIT), &0, &0, &(w.now() + 1_000), &id);
    w.v().unwind_for_exit(&bob, &id, &w.pools["p"], &EURO);
    let cash = w.balance(EURO, &w.vault);
    euro(&w).clawback(&w.vault, &cash);
    let lent_left = w.v().valuation().0;
    assert!(lent_left > 0 && lent_left < 200 * UNIT);
    // The queue is not locked: take out of the pool again, then be paid half of what is left.
    w.v().unwind_for_exit(&bob, &id, &w.pools["p"], &EURO);
    assert_eq!(w.v().process_redemption(&bob, &id).0, lent_left / 2);
    assert_eq!(w.exit("alice", 100 * UNIT).unwrap().0, lent_left - lent_left / 2);
}

#[test]
fn a_take_back_from_a_members_own_account_does_not_touch_the_group() {
    let w = lent(true);
    euro(&w).clawback(&w.addr("alice"), &held(&w, "alice"));
    assert_eq!(w.exit("bob", 100 * UNIT), Ok((100 * UNIT, 0)));
    assert_eq!(w.exit("alice", 100 * UNIT), Ok((100 * UNIT, 0)));
}
