//! Exits: they need no price, mandate, agent or authority, and nothing that is done to the group or to a
//! pool takes them away or makes them pay less than asked.

use asset_common::*;
use soroban_sdk::testutils::{Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::{vec, IntoVal, Vec};
use sync_asset_vault::Leg;
use sync_tests::{FixtureOracle, UNIT};

use crate::asset_world::*;

pub fn group(mode_: u32) -> World {
    World::active(&Setup::new(mode_), &Terms::new(mode_))
}

/// Alice and bob hold both assets of a MIXED group, part of each lent out.
fn lent_mixed() -> World {
    let w = group(mode::MIXED);
    w.ratio("alice", 300 * UNIT, 900 * UNIT).unwrap();
    w.ratio("bob", 100 * UNIT, 300 * UNIT).unwrap();
    w.supply("pu", USDC, 250 * UNIT).unwrap();
    w.supply("px", XLM, 700 * UNIT).unwrap();
    w
}

#[test]
fn exit_needs_no_mandate_authority_agent_or_price() {
    let w = lent_mixed();
    let shares = w.v().shares(&w.addr("alice"));
    // Paused, revoked, expired, both feeds years stale, and the mandate and authority gone.
    w.m().pause(&w.addr("bob"));
    w.m().revoke_agent(&w.addr("bob"));
    w.at(NOW + 400 * 86_400);
    w.env.register_at(&w.mandate, FixtureOracle, ());
    w.env.register_at(&w.authority, FixtureOracle, ());
    let got = w.exit("alice", shares).unwrap();
    assert_eq!(got, (300 * UNIT, 900 * UNIT));
    // The queue works the same without them.
    let bob = w.addr("bob");
    let id = w.key();
    let rest = w.v().shares(&bob);
    w.v()
        .request_redeem(&bob, &rest, &0, &0, &(w.now() + 100), &id);
    for (pool, asset) in [("pu", USDC), ("px", XLM)] {
        w.v().unwind_for_exit(&bob, &id, &w.pools[pool], &asset);
    }
    assert_eq!(
        w.v().process_redemption(&bob, &id),
        (100 * UNIT, 300 * UNIT)
    );
    assert_eq!(w.v().book().total_shares, 0);
}

#[test]
fn a_pool_that_cannot_pay_never_costs_a_member_more_than_they_named() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 1_800 * UNIT).unwrap();
    w.deposit("bob", USDC, 200 * UNIT).unwrap();
    w.supply("p", USDC, 1_600 * UNIT).unwrap();
    let pool = w.pools["p"].clone();
    w.burn_from(USDC, &pool, w.balance(USDC, &pool));
    // Bob's whole claim is in cash: paid in full.
    assert_eq!(w.exit("bob", 100 * UNIT).unwrap(), (100 * UNIT, 0));
    // Alice's is not: refused, nothing given up.
    assert_eq!(w.exit("alice", 1_800 * UNIT), Err("InsufficientLiquidity"));
    assert_eq!(w.v().shares(&w.addr("alice")), 1_800 * UNIT);
    // Only naming the leg gives it up.
    let forfeit = vec![&w.env, Leg::Pool(pool.clone(), USDC)];
    let out = w
        .v()
        .redeem_in_kind(&w.addr("bob"), &(100 * UNIT), &0, &0, &forfeit, &w.key());
    assert_eq!(out, (300 * UNIT * 100 / 1_900, 0));
}

#[test]
fn an_unreadable_pool_blocks_only_what_is_not_forfeited() {
    let w = lent_mixed();
    let alice = w.addr("alice");
    w.break_reserve("px", XLM);
    assert_eq!(w.exit("alice", UNIT), Err("trap"));
    // Whatever touches every pool fails with it; the list of pools and the books do not, and the
    // server reads those (packages/asset-groups/src/pool-facts.ts) so that this pool can be named.
    assert!(w.v().try_valuation().is_err() && w.v().try_preview_redeem(&UNIT).is_err());
    assert_eq!(w.v().pools().len(), 2);
    assert!(w.v().book().total_shares > 0 && w.v().shares(&alice) > 0);
    let forfeit = vec![&w.env, Leg::Pool(w.pools["px"].clone(), XLM)];
    let (usdc, xlm) = w
        .v()
        .redeem_in_kind(&alice, &(100 * UNIT), &0, &0, &forfeit, &w.key());
    assert!(usdc > 0 && xlm > 0);
}

#[test]
fn a_minimum_and_bad_legs_refuse_and_change_nothing() {
    let w = lent_mixed();
    let alice = w.addr("alice");
    let none: Vec<Leg> = Vec::new(&w.env);
    let try_exit = |legs: &Vec<Leg>, shares: i128, min: i128| {
        outcome(
            w.v()
                .try_redeem_in_kind(&alice, &shares, &min, &0, legs, &w.key()),
        )
    };
    let before = w.v().book();
    assert_eq!(try_exit(&none, 300 * UNIT, 300 * UNIT + 1), Err("MinOut"));
    assert_eq!(try_exit(&none, 0, 0), Err("BadAmount"));
    assert_eq!(try_exit(&none, -1, 0), Err("BadAmount"));
    assert_eq!(
        try_exit(&none, 300 * UNIT + 1, 0),
        Err("InsufficientShares")
    );
    let pu = w.pools["pu"].clone();
    for legs in [
        vec![&w.env, Leg::Free(2)],
        vec![&w.env, Leg::Pool(pu.clone(), XLM)],
        vec![&w.env, Leg::Free(0), Leg::Free(0)],
        vec![&w.env, Leg::Free(0), Leg::Reserved(0)],
        vec![&w.env, Leg::Reserved(1), Leg::Free(1)],
        vec![&w.env, Leg::Pool(w.addr("alice"), USDC)],
    ] {
        assert_eq!(try_exit(&legs, UNIT, 0), Err("BadLeg"));
    }
    assert_eq!(w.v().book(), before);
}

#[test]
fn a_queued_exit_keeps_its_cash_from_the_agent_and_from_other_members() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    w.deposit("bob", USDC, 1_000 * UNIT).unwrap();
    w.supply("p", USDC, 1_600 * UNIT).unwrap();
    let alice = w.addr("alice");
    let id = w.key();
    w.v()
        .request_redeem(&alice, &(500 * UNIT), &0, &0, &(w.now() + 1_000), &id);
    let pool = w.pools["p"].clone();
    w.v().unwind_for_exit(&alice, &id, &pool, &USDC);
    let earmarked = w.v().book().earmarked.get_unchecked(0);
    assert!(earmarked > 0);
    // Locked shares cannot leave twice.
    assert_eq!(w.exit("alice", 500 * UNIT + 1), Err("InsufficientShares"));
    // The agent cannot lend the earmark, however the reserve is set.
    let free = w.v().book().free.get_unchecked(0);
    assert_eq!(
        w.supply("p", USDC, free - earmarked + 1),
        Err("InsufficientLiquidity")
    );
    // Bob exits; alice is still paid in full by anyone.
    w.exit("bob", 1_000 * UNIT).unwrap();
    w.v().unwind_for_exit(&alice, &id, &pool, &USDC);
    w.env.set_auths(&[]);
    assert_eq!(w.v().process_redemption(&alice, &id), (500 * UNIT, 0));
}

#[test]
fn a_clawback_voids_earmarks_without_locking_the_queue() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.deposit("bob", USDC, 100 * UNIT).unwrap();
    w.supply("p", USDC, 160 * UNIT).unwrap();
    let alice = w.addr("alice");
    let id = w.key();
    w.v()
        .request_redeem(&alice, &(100 * UNIT), &0, &0, &(w.now() + 50), &id);
    w.v().unwind_for_exit(&alice, &id, &w.pools["p"], &USDC);
    w.burn_from(USDC, &w.vault, w.balance(USDC, &w.vault));
    // The pool still holds money: unwind again, then pay what is left.
    w.v().unwind_for_exit(&alice, &id, &w.pools["p"], &USDC);
    let (usdc, _) = w.v().process_redemption(&alice, &id);
    assert!(usdc > 0);
}

#[test]
fn anyone_cancels_only_an_expired_request() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let (alice, bob) = (w.addr("alice"), w.addr("bob"));
    let id = w.key();
    w.v()
        .request_redeem(&alice, &(100 * UNIT), &0, &0, &(w.now() + 50), &id);
    assert_eq!(
        outcome(w.v().try_cancel_redeem(&bob, &alice, &id)),
        Err("NotOwner")
    );
    w.at(w.now() + 51);
    assert_eq!(
        outcome(w.v().try_process_redemption(&alice, &id)),
        Err("DeadlinePassed")
    );
    w.env.set_auths(&[]);
    w.v().cancel_redeem(&bob, &alice, &id);
    assert_eq!(w.v().locked(&alice), 0);
    assert_eq!(w.v().shares(&alice), 100 * UNIT);
}

#[test]
fn every_exit_path_needs_exactly_the_members_signature() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.supply("p", USDC, 80 * UNIT).unwrap();
    let (alice, bob) = (w.addr("alice"), w.addr("bob"));
    let env = &w.env;
    let id = w.key();
    let forfeit: Vec<Leg> = Vec::new(env);
    env.set_auths(&[]);
    assert!(w
        .v()
        .try_redeem_in_kind(&alice, &UNIT, &0, &0, &forfeit, &id)
        .is_err());
    assert!(w
        .v()
        .try_request_redeem(&alice, &UNIT, &0, &0, &(w.now() + 1), &id)
        .is_err());
    // Another member's signature is not hers.
    let args = (
        alice.clone(),
        UNIT,
        0i128,
        0i128,
        forfeit.clone(),
        id.clone(),
    )
        .into_val(env);
    env.mock_auths(&[MockAuth {
        address: &bob,
        invoke: &MockAuthInvoke {
            contract: &w.vault,
            fn_name: "redeem_in_kind",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(w
        .v()
        .try_redeem_in_kind(&alice, &UNIT, &0, &0, &forfeit, &id)
        .is_err());
    // Her own signature over other numbers is not this call.
    let args = (
        alice.clone(),
        UNIT,
        0i128,
        0i128,
        forfeit.clone(),
        id.clone(),
    )
        .into_val(env);
    env.mock_auths(&[MockAuth {
        address: &alice,
        invoke: &MockAuthInvoke {
            contract: &w.vault,
            fn_name: "redeem_in_kind",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(w
        .v()
        .try_redeem_in_kind(&alice, &(2 * UNIT), &0, &0, &forfeit, &id)
        .is_err());
    assert_eq!(
        w.v().redeem_in_kind(&alice, &UNIT, &0, &0, &forfeit, &id),
        (UNIT, 0)
    );
    assert_eq!(env.auths().len(), 1);
    assert_eq!(env.auths()[0].0, alice);
}

/// Three weeks without maintenance: the instance and code have outlived their lifetime. The test host
/// restores expired entries by itself; the network restores the entries the transaction lists and charges
/// that transaction for it (CAP-0066). No contract code can change who pays.
#[test]
fn an_exit_works_after_the_instance_and_code_lapsed() {
    let w = lent_mixed();
    w.env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = 120_960;
        l.sequence_number += 3_000_000;
    });
    let shares = w.v().shares(&w.addr("alice"));
    assert_eq!(w.exit("alice", shares).unwrap(), (300 * UNIT, 900 * UNIT));
}
