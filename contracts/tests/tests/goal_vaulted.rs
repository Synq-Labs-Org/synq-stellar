//! Filled from a real group vault: only the member's own share moves, and a failure at any step leaves
//! shares, balances and the goal as they were.

use asset_common::{mode, USDC, XLM};
use sync_goal_vault::Terms;
use sync_tests::UNIT;

use crate::goal_world::*;

/// Everything a failed call must leave alone.
fn picture(g: &G, id: &soroban_sdk::BytesN<32>) -> [i128; 10] {
    let w = &g.w;
    let (a, b) = (w.addr("alice"), w.addr("bob"));
    [
        w.v().shares(&a),
        w.v().shares(&b),
        w.v().book().total_shares,
        w.balance(USDC, &a),
        w.balance(XLM, &a),
        w.balance(USDC, &w.vault),
        w.balance(XLM, &w.vault),
        g.held(),
        g.raised(id),
        g.given(id, "alice"),
    ]
}

/// Alice and bob hold 300 and 100 of a USDC group, 250 of it lent out.
fn lent() -> G {
    let g = G::new(mode::USDC_ONLY);
    g.w.deposit("alice", USDC, 300 * UNIT).unwrap();
    g.w.deposit("bob", USDC, 100 * UNIT).unwrap();
    g.w.supply("p", USDC, 250 * UNIT).unwrap();
    g
}

#[test]
fn a_lent_share_fills_a_goal_and_the_rest_stays_with_the_member() {
    let g = lent();
    let id = g.open();
    let (mine, bobs) = (g.usdc("alice"), g.w.v().shares(&g.w.addr("bob")));
    // 200 shares come out, partly from the pool; the goal takes 100.
    g.from_vault("alice", &id, 100 * UNIT, 200 * UNIT, (200 * UNIT, 0))
        .unwrap();
    assert_eq!(g.usdc("alice"), mine + 100 * UNIT);
    assert_eq!(g.w.v().shares(&g.w.addr("alice")), 100 * UNIT);
    assert_eq!(g.w.v().shares(&g.w.addr("bob")), bobs);
    assert_eq!((g.raised(&id), g.held()), (100 * UNIT, 100 * UNIT));
    g.pay(&id).unwrap();
}

#[test]
fn every_way_of_failing_leaves_shares_balances_and_the_goal_unchanged() {
    let g = lent();
    let id = g.open();
    g.give("bob", &id, 10 * UNIT).unwrap();
    let before = picture(&g, &id);
    let refused = |amount, shares, min| {
        let err = g
            .from_vault("alice", &id, amount, shares, (min, 0))
            .unwrap_err();
        assert_eq!(picture(&g, &id), before, "{err}");
        err
    };
    // The goal's own checks.
    assert_eq!(refused(91 * UNIT, 91 * UNIT, 0), "OverTarget");
    assert_eq!(refused(0, UNIT, 0), "BadAmount");
    // The vault's.
    assert_eq!(refused(UNIT, 301 * UNIT, 0), "InsufficientShares");
    assert_eq!(refused(UNIT, UNIT, 2 * UNIT), "MinOut");
    assert_eq!(refused(UNIT, 0, 0), "BadAmount");
    // The take: the member's account cannot cover what the redemption did not bring.
    let alice = g.w.addr("alice");
    g.w.burn_from(USDC, &alice, g.usdc("alice"));
    let before = picture(&g, &id);
    assert!(g
        .from_vault("alice", &id, 20 * UNIT, 10 * UNIT, (0, 0))
        .is_err());
    assert_eq!(picture(&g, &id), before);
}

#[test]
fn a_pool_that_cannot_pay_fails_the_whole_call() {
    let g = lent();
    let id = g.open();
    let pool = g.w.pools["p"].clone();
    g.w.burn_from(USDC, &pool, g.w.balance(USDC, &pool));
    let before = picture(&g, &id);
    assert_eq!(
        g.from_vault("alice", &id, 100 * UNIT, 300 * UNIT, (100 * UNIT, 0)),
        Err("InsufficientLiquidity")
    );
    assert_eq!(picture(&g, &id), before);
    // What the vault still holds in cash can be given.
    g.from_vault("alice", &id, 40 * UNIT, 40 * UNIT, (40 * UNIT, 0))
        .unwrap();
}

#[test]
fn a_paused_group_still_fills_a_goal_and_a_queued_exit_keeps_its_shares() {
    let g = lent();
    let id = g.open();
    let alice = g.w.addr("alice");
    let request = g.w.key();
    g.w.v()
        .request_redeem(&alice, &(280 * UNIT), &0, &0, &(g.w.now() + 100), &request);
    g.w.m().pause(&g.w.addr("bob"));
    g.w.m().revoke_agent(&g.w.addr("bob"));
    let before = picture(&g, &id);
    assert_eq!(
        g.from_vault("alice", &id, 21 * UNIT, 21 * UNIT, (0, 0)),
        Err("InsufficientShares")
    );
    assert_eq!(picture(&g, &id), before);
    g.from_vault("alice", &id, 20 * UNIT, 20 * UNIT, (20 * UNIT, 0))
        .unwrap();
    assert_eq!(g.w.v().locked(&alice), 280 * UNIT);
}

#[test]
fn a_mixed_group_pays_in_both_coins_and_the_goal_takes_only_its_own() {
    let g = G::new(mode::MIXED);
    g.w.ratio("alice", 300 * UNIT, 900 * UNIT).unwrap();
    g.w.supply("pu", USDC, 200 * UNIT).unwrap();
    g.w.supply("px", XLM, 600 * UNIT).unwrap();
    let alice = g.w.addr("alice");
    let shares = g.w.v().shares(&alice) / 3;
    let out = g.w.v().preview_redeem(&shares);
    let id = g.create(&g.terms(out.0, 1)).unwrap();
    let (u, x) = (g.usdc("alice"), g.w.balance(XLM, &alice));
    g.from_vault("alice", &id, out.0, shares, (out.0, out.1))
        .unwrap();
    assert_eq!((g.usdc("alice"), g.w.balance(XLM, &alice)), (u, x + out.1));
    g.pay(&id).unwrap();

    let t = Terms {
        token: g.w.xlm.clone(),
        ..g.terms(out.1, 2)
    };
    let id = g.create(&t).unwrap();
    let out = g.w.v().preview_redeem(&shares);
    g.from_vault("alice", &id, out.1, shares, (out.0, out.1))
        .unwrap();
}
