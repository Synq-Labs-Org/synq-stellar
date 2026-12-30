//! Exits, execution constraints, exact token authority, debt and storage lifetime.

use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _},
    token::StellarAssetClient,
    Address, IntoVal,
};
use sync_common::{action, TTL_EXTEND_TO};
use sync_tests::*;

fn funded(opts: Opts) -> (H, u64) {
    let h = H::with(opts);
    if h.opts.members == 1 {
        h.deposit(&h.members[0], 1_000 * UNIT);
    } else {
        h.deposit(&h.members[0], 600 * UNIT);
        h.deposit(&h.members[1], 400 * UNIT);
    }
    let root = h.open_root();
    (h, root)
}

#[test]
fn exit_insufficient_liquidity_is_a_no_op_then_unwind_works_without_the_agent() {
    for stop in 0..3 {
        let (h, root) = funded(Opts::default());
        h.exec(&h.ticket(root, action::SUPPLY, 500 * UNIT));
        h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 300 * UNIT));
        let m = h.members[0].clone();
        match stop {
            0 => h.pause(&h.members[2]),
            1 => h.revoke(&h.members[2]),
            _ => h.advance(1_000_000),
        }
        let id = h.request(&m, 600 * UNIT);
        h.no_auth();
        assert_eq!(code(h.v().try_execute_redeem(&id)), 325);
        assert_eq!(
            (h.v().shares(&m), h.v().locked(&m), h.val().idle),
            (600 * UNIT, 600 * UNIT, 200 * UNIT)
        );
        // Only the request's owner can unwind, with their own signature.
        h.auth(
            &h.members[1],
            &h.vault,
            "unwind_for_exit",
            (m.clone(), id, h.pool.clone()).into_val(&h.env),
        );
        assert_auth_failure(h.v().try_unwind_for_exit(&m, &id, &h.pool));
        // What is lacking (400) and the exit buffer on the claim, supply first.
        let got = buffered(600 * UNIT) - 200 * UNIT;
        assert_eq!(h.try_unwind(&m, id, &h.pool).unwrap().unwrap(), got);
        assert_eq!(h.val().idle, buffered(600 * UNIT));
        assert_eq!(code(h.try_unwind(&m, id, &h.pool)), 327);
        assert_eq!(h.redeem(id), 600 * UNIT);
        assert_eq!(h.val().nav, 400 * UNIT);
    }
}

#[test]
fn exit_lock_cancel_deadline_and_reserved_exits() {
    let (h, root) = funded(Opts::default());
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    assert_eq!(code(h.try_request(&m, 1, 0)), 321);
    assert_eq!(h.val().reserved_exits, 600 * UNIT);
    // Reserve is 10% of NAV (100) plus pending exits (600): at most 300 can be supplied.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 300 * UNIT + 1))),
        333
    );
    assert_eq!(h.val().positions, 0);
    assert_eq!(
        h.a().lease(&root).unwrap().spent,
        0,
        "failure reverts budget use"
    );
    h.exec(&h.ticket(root, action::SUPPLY, 300 * UNIT));
    h.cancel(&m, id);
    assert_eq!(h.v().locked(&m), 0);
    assert!(h.v().request(&id).is_none());
    let id = h.request(&m, UNIT);
    h.advance(2_000);
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&id)), 308);
    assert_eq!(code(h.try_unwind(&m, id, &h.pool)), 308);
    h.cancel(&m, id);
}

#[test]
fn exit_unwind_partial_when_pool_is_illiquid_and_across_two_pools() {
    let (h, root) = funded(Opts::default());
    h.exec(&h.ticket(root, action::SUPPLY, 500 * UNIT));
    let mut t = h.ticket(root, action::SUPPLY, 400 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    // Drain the first pool's cash to 50.
    h.env.mock_all_auths();
    h.token().burn(&h.pool, &(450 * UNIT));
    h.env.set_auths(&[]);
    assert_eq!(h.try_unwind(&m, id, &h.pool).unwrap().unwrap(), 50 * UNIT);
    assert_eq!(h.try_unwind(&m, id, &h.pool2).unwrap().unwrap(), 400 * UNIT);
    let unknown = Address::generate(&h.env);
    assert_eq!(code(h.try_unwind(&m, id, &unknown)), 328);
}

#[test]
fn exec_exposure_and_reserve_limits_revert_everything() {
    let (h, root) = funded(Opts {
        max_exposure_bps: 5_000,
        ..Opts::default()
    });
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 501 * UNIT))),
        334
    );
    assert_eq!((h.val().idle, h.val().positions), (1_000 * UNIT, 0));
    assert_eq!(h.balance(&h.pool), 0);
    h.exec(&h.ticket(root, action::SUPPLY, 500 * UNIT));
    let mut t = h.ticket(root, action::SUPPLY, 401 * UNIT);
    t.pool = h.pool2.clone();
    assert_eq!(code(h.try_exec(&t)), 333);
}

#[test]
fn exec_min_effect_and_measured_deltas() {
    let (h, root) = funded(Opts::default());
    let mut t = h.ticket(root, action::SUPPLY, 100 * UNIT);
    t.min_effect = 100 * UNIT + 1;
    assert_eq!(code(h.try_exec(&t)), 332);
    let mut t = h.ticket(root, action::SUPPLY, 100 * UNIT);
    t.min_effect = -1;
    assert_eq!(code(h.try_exec(&t)), 311);
    h.exec(&h.ticket(root, action::SUPPLY, 100 * UNIT));
    let mut t = h.ticket(root, action::WITHDRAW, 100 * UNIT);
    t.min_effect = 100 * UNIT + 1;
    assert_eq!(code(h.try_exec(&t)), 332);
    // Asking for more than the position pays the position.
    assert_eq!(
        h.exec(&h.ticket(root, action::WITHDRAW, 500 * UNIT)),
        100 * UNIT
    );
    assert_eq!(h.v().position(&h.pool).supply, 0);
    assert!(h.v().position(&h.pool).empty);
}

#[test]
fn exec_token_authority_is_exact_and_leaves_no_allowance() {
    let (h, root) = funded(Opts::default());
    // A pool that pulls any other amount than the ticket's gets nothing.
    for pull in [100 * UNIT + 1, 100 * UNIT - 1, 1_000 * UNIT] {
        h.p().set_pull_override(&pull);
        assert_auth_failure(h.try_exec(&h.ticket(root, action::SUPPLY, 100 * UNIT)));
        assert_eq!(h.balance(&h.vault), 1_000 * UNIT);
        assert_eq!(h.val().positions, 0);
    }
    h.p().set_pull_override(&(100 * UNIT));
    h.exec(&h.ticket(root, action::SUPPLY, 100 * UNIT));
    assert_eq!(h.token().allowance(&h.vault, &h.pool), 0);
}

#[test]
fn exec_pool_code_hash_must_match_the_rule() {
    let h = H::with(Opts {
        activate: false,
        ..Opts::default()
    });
    let mut p = h.params(1);
    let mut r = p.pools.get_unchecked(0);
    r.wasm_hash = soroban_sdk::BytesN::from_array(&h.env, &[5; 32]);
    p.pools.set(0, r.clone());
    h.activate(&p);
    h.deposit(&h.members[0], 100 * UNIT);
    let root = h.open_root();
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.pool = r.pool;
    assert_eq!(code(h.try_exec(&t)), 329);
    assert_eq!(h.a().lease(&root).unwrap().spent, 0);
}

#[test]
fn exec_removed_pool_still_counts_in_nav_and_can_be_exited() {
    let (h, root) = funded(Opts::default());
    let mut t = h.ticket(root, action::SUPPLY, 500 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    let mut p = h.params(2);
    let keep = p.pools.iter().position(|r| r.pool == h.pool).unwrap() as u32;
    let rule = p.pools.get_unchecked(keep);
    p.pools = soroban_sdk::vec![&h.env, rule];
    h.activate(&p);
    assert_eq!(h.val().nav, 1_000 * UNIT);
    let id = h.request(&h.members[0], 600 * UNIT);
    h.try_unwind(&h.members[0], id, &h.pool2).unwrap().unwrap();
    assert_eq!(h.redeem(id), 600 * UNIT);
}

fn debt(base: bool) -> Opts {
    Opts {
        // Only a sole founder's vault may carry a debt rule.
        members: 1,
        debt_asset_is_base: Some(base),
        ..Opts::default()
    }
}

#[test]
fn debt_base_asset_limits_health_price_and_nav() {
    let (h, root) = funded(debt(true));
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    // Health floor 1.5: 500 * 0.9 / (300 / 0.9) = 1.35.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::BORROW, 300 * UNIT))),
        337
    );
    assert_eq!(h.val().debt, 0);
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));
    let v = h.val();
    assert_eq!(
        (v.idle, v.positions, v.debt, v.nav),
        (700 * UNIT, 500 * UNIT, 200 * UNIT, 1_000 * UNIT)
    );
    // Liabilities are part of a deposit quote.
    let mut q = h.quote();
    q.liabilities = 0;
    assert_eq!(
        code(h.try_deposit(&h.members[0], UNIT, 0, &h.key(), &h.hash(), &q)),
        310
    );
    // Collateral cannot be withdrawn through the health floor, by the agent or by an exit.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::WITHDRAW_COLLATERAL, 200 * UNIT))),
        337
    );
    let id = h.request(&h.members[0], 600 * UNIT);
    h.cancel(&h.members[0], id);
    // Stale price blocks new borrowing.
    h.advance(3_601);
    assert_eq!(code(h.try_exec(&h.ticket(root, action::BORROW, UNIT))), 338);
    FixtureOracleClient::new(&h.env, &h.oracle).set_price(
        &h.asset,
        &0,
        &h.env.ledger().timestamp(),
    );
    assert_eq!(code(h.try_exec(&h.ticket(root, action::BORROW, UNIT))), 338);
    // Repaying more than owed refunds the excess and counts only what left the vault.
    assert_eq!(
        h.exec(&h.ticket(root, action::REPAY, 250 * UNIT)),
        200 * UNIT
    );
    let v = h.val();
    assert_eq!((v.idle, v.debt, v.nav), (500 * UNIT, 0, 1_000 * UNIT));
    assert_eq!(h.balance(&h.vault), 500 * UNIT);
    assert_eq!(h.token().allowance(&h.vault, &h.pool), 0);
}

#[test]
fn debt_max_debt_is_enforced() {
    let h = H::with(debt(true));
    h.deposit(&h.members[0], 10_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 1_000 * UNIT));
    let mut t = h.ticket(root, action::SUPPLY_COLLATERAL, 1_000 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    h.exec(&h.ticket(root, action::BORROW, 300 * UNIT));
    let mut t = h.ticket(root, action::BORROW, 201 * UNIT);
    t.pool = h.pool2.clone();
    assert_eq!(code(h.try_exec(&t)), 336);
    t.amount = 200 * UNIT;
    t.nonce = h.key();
    h.exec(&t);
}

#[test]
fn debt_in_another_asset_makes_nav_unpriced_until_repaid() {
    let (h, root) = funded(debt(false));
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    let id = h.request(&h.members[0], 100 * UNIT);
    let q = h.quote();
    h.exec(&h.ticket(root, action::BORROW, 100 * UNIT));
    assert_eq!(code(h.v().try_valuation()), 315);
    assert_eq!(
        code(h.try_deposit(&h.members[0], UNIT, 0, &h.key(), &h.hash(), &q)),
        315
    );
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&id)), 315);
    assert_eq!(code(h.try_unwind(&h.members[0], id, &h.pool)), 315);
    assert_eq!(code(h.try_exec(&h.ticket(root, action::SUPPLY, UNIT))), 315);
    // Interest accrues: the borrowed tokens alone no longer cover the debt.
    h.p()
        .set_rates(&h.other_asset, &1_000_000_000_000, &1_010_000_000_000);
    h.exec(&h.ticket(root, action::REPAY, 100 * UNIT));
    assert_eq!(code(h.v().try_valuation()), 315);
    // Anyone can supply the shortfall; then the agent closes the debt.
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &h.other_asset).mint(&h.vault, &(2 * UNIT));
    h.env.set_auths(&[]);
    h.exec(&h.ticket(root, action::REPAY, 2 * UNIT));
    assert_eq!(h.val().nav, 1_000 * UNIT);
    assert_eq!(h.redeem(id), 100 * UNIT);
}

#[test]
fn storage_rights_entries_get_extended_ttl() {
    let (h, root) = funded(Opts::default());
    // New entries start with 500_000 ledgers in this harness, below the extension target, so passing
    // proves the contracts extended them.
    h.exec(&h.ticket(root, action::SUPPLY, UNIT));
    for c in [&h.vault, &h.authority, &h.mandate] {
        h.env.as_contract(c, || {
            let all = h.env.storage().persistent().all();
            assert!(!all.is_empty());
            for k in all.keys() {
                assert!(h.env.storage().persistent().get_ttl(&k) >= TTL_EXTEND_TO);
            }
        });
    }
}

#[test]
fn exit_unwind_stops_just_short_of_full_pool_utilisation() {
    let (h, root) = funded(Opts::default());
    h.exec(&h.ticket(root, action::SUPPLY, 500 * UNIT));
    h.p().set_borrowed(&h.asset, &(400 * UNIT));
    let id = h.request(&h.members[0], 600 * UNIT);
    let got = h.try_unwind(&h.members[0], id, &h.pool).unwrap().unwrap();
    assert!(got < 100 * UNIT && got > 100 * UNIT - 500, "{got}");
}

#[test]
fn debt_left_after_everyone_exits_blocks_a_new_first_depositor() {
    let h = H::with(debt(true));
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 100 * UNIT));
    // Collateral collapses below the debt.
    h.p()
        .set_rates(&h.asset, &100_000_000_000, &1_000_000_000_000);
    let id = h.request(&h.members[0], 1_000 * UNIT);
    assert_eq!(h.redeem(id), 550 * UNIT);
    assert_eq!(h.val().total_shares, 0);
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&h.members[0], 100 * UNIT, 0, &h.key(), &h.hash(), &q)),
        313
    );
}
