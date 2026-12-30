//! The independent review's tests (docs/security/CONTRACT_REVIEW.md). Each asserts the SAFE behaviour.
//! Where the agreed fix adds a step (a permissionless cancel, `revoke`, `repay_debt`, a one-member debt
//! vault) the test takes that step; `ignore` marks a known limit that was deliberately not changed.
use soroban_sdk::{testutils::Address as _, vec, Address, IntoVal, Vec};
use sync_authority::Authority;
use sync_common::action;
use sync_deposit_receiver::{DepositReceiver, DepositReceiverClient};
use sync_mandate::{Mandate, MandateClient};
use sync_tests::*;

fn receiver(h: &H, max: i128, min_shares: i128) -> (Address, Address, sync_common::Intent) {
    let address = Address::generate(&h.env);
    let recovery = Address::generate(&h.env);
    let mut intent = h.intent(&h.members[0], &address, max);
    intent.min_shares = min_shares;
    h.env.register_at(
        &address,
        DepositReceiver,
        (
            h.vault.clone(),
            h.asset.clone(),
            intent.id.clone(),
            h.members[0].clone(),
            recovery.clone(),
        ),
    );
    (address, recovery, intent)
}

fn sole(base: bool) -> H {
    H::with(Opts {
        members: 1,
        debt_asset_is_base: Some(base),
        ..Opts::default()
    })
}

/// The reviewer's three-member debt vault can no longer be activated at all.
fn shared_debt_is_refused(base: bool) {
    let h = H::with(Opts {
        activate: false,
        debt_asset_is_base: Some(base),
        ..Opts::default()
    });
    let p = h.params(1);
    h.auth(
        &h.members[0],
        &h.mandate,
        "propose",
        (h.members[0].clone(), p.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_propose(&h.members[0], &p)), 105);
}

/// Hands the sole member `amount` of the second asset, to repay from their wallet.
fn fund_other(h: &H, amount: i128) {
    h.env.mock_all_auths();
    soroban_sdk::token::StellarAssetClient::new(&h.env, &h.other_asset)
        .mint(&h.members[0], &amount);
    h.env.set_auths(&[]);
}

// R01: a proposal fully approved BEFORE an emergency stop can be activated by anyone AFTER it.
#[test]
fn r01_pause_and_revoke_survive_a_previously_approved_proposal() {
    let h = H::new();
    let hash = h.propose(&h.members[0], &h.params(2));
    for m in h.members.iter() {
        h.approve(m, &hash);
    }
    h.revoke(&h.members[1]);
    h.pause(&h.members[1]);
    h.no_auth();
    let r = h.m().try_activate(&hash);
    let a = h.m().active().unwrap();
    assert!(
        r.is_err(),
        "activate after stop succeeded: paused={} agent_revoked={}",
        a.paused,
        a.agent_revoked
    );
    assert_eq!(code(r), 106);
    assert!(h.m().proposal().is_none());
    // Each stop discards on its own; a proposal made after it can still resume.
    for stop in 0..2 {
        let v = 3 + stop;
        let hash = h.propose(&h.members[0], &h.params(v));
        for m in h.members.iter() {
            h.approve(m, &hash);
        }
        if stop == 0 {
            h.pause(&h.members[2]);
        } else {
            h.revoke(&h.members[2]);
        }
        assert!(h.m().proposal().is_none());
    }
    h.activate(&h.params(5));
    assert!(!h.m().active().unwrap().paused);
}

// R02: a sub-agent keeps its lease un-closable by holding a zero-budget grandchild.
#[test]
fn r02_child_holder_cannot_block_its_own_revocation() {
    let h = H::new();
    h.deposit(&h.members[0], 100 * UNIT);
    let root = h.open_root();
    let sub = Address::generate(&h.env);
    let pools = vec![&h.env, h.pool.clone()];
    let exp = h.env.ledger().timestamp() + 1_000;
    let child = h
        .try_child(
            &h.agent,
            root,
            &sub,
            action::SUPPLY,
            &pools,
            10 * UNIT,
            50 * UNIT,
            exp,
        )
        .unwrap()
        .unwrap();
    let g1 = h
        .try_child(&sub, child, &sub, action::SUPPLY, &pools, UNIT, 0, exp)
        .unwrap()
        .unwrap();
    // Parent holder tries to close the rogue child.
    h.auth(
        &h.agent,
        &h.authority,
        "close",
        (h.agent.clone(), child).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_close(&h.agent, &child)), 214);
    // Member closes the grandchild, sub-agent immediately opens another.
    h.close(&h.members[0], g1);
    let g2 = h
        .try_child(&sub, child, &sub, action::SUPPLY, &pools, UNIT, 0, exp)
        .unwrap()
        .unwrap();
    let mut t = h.ticket(child, action::SUPPLY, 10 * UNIT);
    t.agent = sub.clone();
    assert_eq!(h.exec(&t), 10 * UNIT); // still spending
                                       // A member revokes the sub-lease at once, open grandchild and all.
    h.revoke_lease(&h.members[0], child);
    for lease in [child, g2] {
        let mut t = h.ticket(lease, action::SUPPLY, UNIT);
        t.agent = sub.clone();
        assert_eq!(code(h.try_exec(&t)), 208);
    }
    assert_eq!(
        code(h.try_child(&sub, child, &sub, action::SUPPLY, &pools, UNIT, 0, exp)),
        208
    );
    h.close(&h.members[0], g2);
    h.close(&h.members[0], child);
    let r = h.a().lease(&root).unwrap();
    assert_eq!((r.reserved, r.spent), (0, 10 * UNIT));
}

// R03: the cash one member unwound for their exit is taken by a later request.
#[test]
fn r03_later_request_cannot_take_cash_unwound_for_an_earlier_one() {
    let h = H::new();
    let (a, b) = (h.members[0].clone(), h.members[1].clone());
    h.deposit(&a, 600 * UNIT);
    h.deposit(&b, 400 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 900 * UNIT));
    // Third parties borrow: the pool is left with only 500 of cash.
    h.env.mock_all_auths();
    h.token().transfer(&h.pool, &h.outsider, &(400 * UNIT));
    h.env.set_auths(&[]);
    let ida = h.request(&a, 600 * UNIT);
    assert_eq!(h.try_unwind(&a, ida, &h.pool).unwrap().unwrap(), 500 * UNIT);
    assert_eq!(h.val().idle, 600 * UNIT); // exactly A's claim
    let idb = h.request(&b, 400 * UNIT);
    h.no_auth();
    let rb = h.v().try_execute_redeem(&idb);
    assert_eq!(code(rb), 325);
    let ra = h.v().try_execute_redeem(&ida);
    assert!(
        ra.is_ok(),
        "A lost its unwound cash to B (A: {ra:?}, idle left {})",
        h.val().idle
    );
}

// R04: a never-executable (or expired) request still reserves cash against the agent.
#[test]
fn r04_expired_unfillable_request_does_not_block_the_agent() {
    let h = H::new();
    h.deposit(&h.members[0], 600 * UNIT);
    h.deposit(&h.members[1], 400 * UNIT);
    let id = h
        .try_request(&h.members[0], 600 * UNIT, i128::MAX)
        .unwrap()
        .unwrap();
    h.advance(2_000); // past the request deadline of +1000
                      // The fix: anyone may cancel an expired request, with no signature.
    h.no_auth();
    h.v().cancel_redeem(&h.members[0], &id);
    let root = h.open_root();
    let r = h.try_exec(&h.ticket(root, action::SUPPLY, 500 * UNIT));
    assert!(
        r.is_ok(),
        "dead request still reserves {}: {r:?}",
        h.val().reserved_exits
    );
}

// R05: one member's pending request blocks the agent from REPAYING debt.
#[test]
fn r05_pending_exit_does_not_block_debt_repayment() {
    shared_debt_is_refused(true);
    let h = sole(true);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));
    let mut t = h.ticket(root, action::SUPPLY, 600 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    h.request(&h.members[0], 500 * UNIT);
    let r = h.try_exec(&h.ticket(root, action::REPAY, 50 * UNIT));
    assert!(
        r.is_ok(),
        "risk-reducing repay refused: {r:?} idle={} reserved={}",
        h.val().idle,
        h.val().reserved_exits
    );
}

// R06 (fixture): foreign debt plus any interest cannot be repaid from vault holdings.
#[test]
fn r06_foreign_debt_dust_does_not_freeze_exits() {
    shared_debt_is_refused(false);
    let h = sole(false);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 1)); // one atom of the foreign asset
    let d = h.p().get_reserve(&h.other_asset).data.d_rate;
    h.p().set_rates(
        &h.other_asset,
        &h.p().get_reserve(&h.asset).data.b_rate,
        &(d + d / 1_000_000),
    );
    let _ = h.try_exec(&h.ticket(root, action::REPAY, 1));
    let id = h.request(&h.members[0], 100 * UNIT); // most cash is idle (500)
    fund_other(&h, 10);
    h.try_repay(&h.members[0], &h.pool, &h.other_asset, 10, true)
        .unwrap()
        .unwrap();
    h.no_auth();
    let r = h.v().try_execute_redeem(&id);
    assert!(r.is_ok(), "exit frozen with 500 idle: redeem={r:?}");
}

// R08: share price inflation through redemption rounding, no donation needed.
#[test]
fn r08_share_price_cannot_be_inflated_to_rob_a_later_depositor() {
    let h = H::new();
    let (att, vic) = (h.members[0].clone(), h.members[1].clone());
    let start = h.balance(&att);
    h.deposit(&att, UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, UNIT / 2));
    h.move_rate(&h.pool, 100); // any yield makes the price non-integral
    let s = h.val().total_shares;
    let id = h.request(&att, s - 1);
    h.try_unwind(&att, id, &h.pool).unwrap().unwrap();
    h.redeem(id);
    // The ratchet's first round mints one share, which is now refused.
    let price = h.val().nav;
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&att, 2 * price - 1, 0, &h.key(), &h.hash(), &q)),
        312
    );
    assert_eq!(h.val().nav, price);
    let amount = 207 * UNIT;
    let vstart = h.balance(&vic);
    let got = h.deposit(&vic, amount);
    let id = h.request(&vic, got);
    let back = h.redeem(id);
    let id = h.request(&att, h.v().shares(&att));
    let _ = h.try_unwind(&att, id, &h.pool);
    h.redeem(id);
    let profit = h.balance(&att) - start;
    assert!(
        vstart - h.balance(&vic) <= amount / 10_000 + 1,
        "price={price} victim deposited {amount} got {got} share back {back}; attacker profit {profit}"
    );
}

// R09a: any member can squat a receiver's intent id.
#[test]
#[ignore = "known limit L1: intent ids are first come, first served; funds only go to recovery"]
fn r09a_another_member_cannot_squat_an_intent_id() {
    let h = H::new();
    let (_addr, _rec, intent) = receiver(&h, 100 * UNIT, MIN_MINT);
    let mut squat = intent.clone();
    squat.member = h.members[1].clone();
    squat.receiver = h.members[1].clone();
    h.register(&squat);
    h.auth(
        &intent.member,
        &h.vault,
        "register_intent",
        (intent.clone(),).into_val(&h.env),
    );
    let r = h.v().try_register_intent(&intent);
    assert!(r.is_ok(), "owner of the receiver locked out: {r:?}");
}

// R09b: one atom of dust plus a permissionless finalize consumes the intent before funds arrive.
#[test]
fn r09b_dust_finalize_cannot_burn_the_intent() {
    let h = H::new();
    h.deposit(&h.members[2], 10 * UNIT);
    let (addr, recovery, intent) = receiver(&h, 100 * UNIT, MIN_MINT);
    h.register(&intent);
    h.donate(&h.outsider, &addr, 1);
    h.no_auth();
    let c = DepositReceiverClient::new(&h.env, &addr);
    assert_eq!(code(c.try_finalize()), 312);
    h.donate(&h.outsider, &addr, 100 * UNIT); // the real transfer lands
    h.no_auth();
    let r = c.try_finalize();
    let back = c.recover();
    assert!(
        r.is_ok(),
        "shares={} and {back} bounced to recovery ({})",
        h.v().shares(&h.members[0]),
        h.balance(&recovery)
    );
    assert_eq!(back, 1);
}

// R10: an intent whose min_shares can no longer be met cannot be cancelled; funds sit until expiry.
#[test]
fn r10_unfillable_intent_funds_are_recoverable() {
    let h = H::new();
    h.deposit(&h.members[2], 10 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 9 * UNIT));
    let (address, recovery, mut intent) = receiver(&h, 100 * UNIT, 100 * UNIT);
    intent.expires_at = u64::MAX;
    h.register(&intent);
    h.move_rate(&h.pool, 100); // ordinary yield while the bridge transfer is in flight
    h.donate(&h.outsider, &address, 100 * UNIT);
    h.no_auth();
    let c = DepositReceiverClient::new(&h.env, &address);
    assert_eq!(code(c.try_finalize()), 312);
    assert_eq!(code(c.try_recover()), 405);
    // Only the intent's member can cancel it.
    h.auth(
        &h.members[1],
        &h.vault,
        "cancel_intent",
        (h.members[1].clone(), intent.id.clone()).into_val(&h.env),
    );
    assert_eq!(
        code(h.v().try_cancel_intent(&h.members[1], &intent.id)),
        323
    );
    h.auth(
        &h.members[1],
        &h.vault,
        "cancel_intent",
        (h.members[0].clone(), intent.id.clone()).into_val(&h.env),
    );
    assert_auth_failure(h.v().try_cancel_intent(&h.members[0], &intent.id));
    h.cancel_intent(&h.members[0], &intent.id);
    assert!(!h.v().intent_live(&intent.id));
    h.auth(
        &h.members[0],
        &h.vault,
        "cancel_intent",
        (h.members[0].clone(), intent.id.clone()).into_val(&h.env),
    );
    assert_eq!(
        code(h.v().try_cancel_intent(&h.members[0], &intent.id)),
        320
    );
    h.no_auth();
    assert_eq!(code(c.try_finalize()), 320);
    assert_eq!(c.recover(), 100 * UNIT);
    assert_eq!(h.balance(&recovery), 100 * UNIT);
}

// R11: the vault trusts the authority alone for pause/revoke; a mis-wired authority ignores them.
#[test]
fn r11_vault_honours_its_own_mandate_pause() {
    for stop in 0..2 {
        let h = H::new();
        h.deposit(&h.members[0], 100 * UNIT);
        let p = h.params(1);
        let other = Address::generate(&h.env);
        let mut founders = Vec::new(&h.env);
        for m in &h.members {
            founders.push_back(m.clone());
        }
        h.env.register_at(
            &other,
            Mandate,
            (
                h.group_id.clone(),
                h.vault.clone(),
                h.authority.clone(),
                h.asset.clone(),
                founders,
            ),
        );
        h.env
            .register_at(&h.authority, Authority, (other.clone(), h.vault.clone()));
        let c = MandateClient::new(&h.env, &other);
        h.auth(
            &h.members[0],
            &other,
            "propose",
            (h.members[0].clone(), p.clone()).into_val(&h.env),
        );
        let hash = c.propose(&h.members[0], &p);
        for m in &h.members {
            h.auth(
                m,
                &other,
                "approve",
                (m.clone(), hash.clone()).into_val(&h.env),
            );
            c.approve(m, &hash);
        }
        h.no_auth();
        c.activate(&hash);
        let root = h.open_root();
        // The vault's own mandate; the authority still reads an open one.
        if stop == 0 {
            h.pause(&h.members[0]);
        } else {
            h.revoke(&h.members[0]);
        }
        let mut t = h.ticket(root, action::SUPPLY, 50 * UNIT);
        t.epoch = c.active().unwrap().epoch;
        let r = h.try_exec(&t);
        assert_eq!(code(r), if stop == 0 { 304 } else { 341 });
        let wiring = h.v().config();
        assert_eq!(
            (wiring.mandate, wiring.authority, wiring.asset),
            (h.mandate.clone(), h.authority.clone(), h.asset.clone())
        );
    }
}

// R12: fixed (not rolling) period window allows twice the cap back to back.
#[test]
#[ignore = "known limit L4: the period cap is a fixed window, so up to twice the cap fits across a reset"]
fn r12_period_cap_holds_over_any_window() {
    let h = H::with(Opts {
        max_period_spend: 100 * UNIT,
        ..Opts::default()
    });
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, UNIT));
    h.advance(86_390);
    h.exec(&h.ticket(root, action::SUPPLY, 99 * UNIT));
    h.advance(10);
    let r = h.try_exec(&h.ticket(root, action::SUPPLY, 100 * UNIT));
    assert!(
        r.is_err(),
        "199 units supplied within 10 seconds under a 100 per day cap"
    );
}

// R13: dust deposits by one member invalidate another's signed quote.
#[test]
fn r13_dust_deposit_cannot_invalidate_a_quote() {
    let h = H::new();
    h.deposit(&h.members[0], 100 * UNIT);
    let q = h.quote();
    let hash = h.hash();
    h.deposit(&h.members[1], MIN_MINT); // the smallest deposit there now is
    let r = h.try_deposit(&h.members[2], 10 * UNIT, 0, &h.key(), &hash, &q);
    assert!(r.is_ok(), "refused: {r:?}");
}

// R06b: once paused, nobody can repay foreign debt, so the freeze has no in-contract way out.
#[test]
fn r06b_paused_vault_with_foreign_debt_can_still_pay_members() {
    let h = sole(false);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, UNIT));
    h.pause(&h.members[0]);
    let id = h.request(&h.members[0], 100 * UNIT);
    fund_other(&h, 2 * UNIT);
    let other = soroban_sdk::token::Client::new(&h.env, &h.other_asset);
    let held = other.balance(&h.vault);
    assert_eq!(
        h.try_repay(&h.members[0], &h.pool, &h.other_asset, 2 * UNIT, true)
            .unwrap()
            .unwrap(),
        UNIT
    );
    // The surplus went back to the wallet and nothing is left allowed.
    assert_eq!(other.balance(&h.members[0]), UNIT);
    assert_eq!(other.balance(&h.vault), held);
    assert_eq!(other.allowance(&h.vault, &h.pool), 0);
    h.no_auth();
    let r = h.v().try_execute_redeem(&id);
    assert!(r.is_ok(), "frozen: redeem={r:?}");
}

// R14: with base debt, a pause strands collateral: no one can repay and exits hit the health floor.
#[test]
fn r14_paused_vault_with_base_debt_lets_the_sole_owner_exit_their_nav() {
    let h = sole(true);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));
    let mut t = h.ticket(root, action::SUPPLY, 600 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    h.pause(&h.members[0]);
    let id = h.request(&h.members[0], 1_000 * UNIT);
    h.try_unwind(&h.members[0], id, &h.pool2).unwrap().unwrap();
    // Earmarked cash is not spent on debt: the owner cancels their own request first.
    assert_eq!(
        code(h.try_repay(&h.members[0], &h.pool, &h.asset, 200 * UNIT, false)),
        325
    );
    h.cancel(&h.members[0], id);
    assert_eq!(
        h.try_repay(&h.members[0], &h.pool, &h.asset, 250 * UNIT, false)
            .unwrap()
            .unwrap(),
        200 * UNIT
    );
    assert_eq!((h.val().idle, h.val().debt), (500 * UNIT, 0));
    let id = h.request(&h.members[0], 1_000 * UNIT);
    let r = h.try_unwind(&h.members[0], id, &h.pool);
    assert!(
        r.is_ok(),
        "nav={} idle={} and collateral cannot be unwound: {r:?}",
        h.val().nav,
        h.val().idle
    );
    assert_eq!(h.redeem(id), 1_000 * UNIT);
}

// R15: recover() before the intent is registered (the ABI lists only finalize / expiry / dead mandate).
#[test]
#[ignore = "known limit L2: recover() is open before registration so funds cannot be stranded"]
fn r15_recover_refused_before_the_intent_is_registered() {
    let h = H::new();
    let (addr, _rec, _intent) = receiver(&h, 100 * UNIT, MIN_MINT);
    h.donate(&h.outsider, &addr, 100 * UNIT);
    h.no_auth();
    let r = DepositReceiverClient::new(&h.env, &addr).try_recover();
    assert!(
        r.is_err(),
        "anyone bounced the funds before registration: {r:?}"
    );
}

// R16: one broken pool blocks every exit, including exits payable from idle cash.
#[test]
#[ignore = "known limit M8: NAV needs every tracked pool to answer"]
fn r16_broken_pool_does_not_freeze_idle_cash() {
    let h = H::new();
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 100 * UNIT));
    h.env.register_at(&h.pool, FixtureOracle, ()); // the pool no longer answers
    let id = h.request(&h.members[0], 10 * UNIT);
    h.no_auth();
    let r = h.v().try_execute_redeem(&id);
    assert!(r.is_ok(), "900 idle but a 10 unit exit fails: {r:?}");
}
