//! Refusals that no other test reached: each of these still passed with its protection taken out.

use asset_common::*;
use soroban_sdk::{vec, BytesN};
use sync_asset_vault::Leg;
use sync_tests::UNIT;

use crate::asset_exits::group;
use crate::asset_world::*;

fn activate(w: &World, name: &str) -> Result<(), &'static str> {
    outcome(w.m().try_activate(&w.hash(name)))
}

fn three() -> Terms {
    let mut t = Terms::new(mode::USDC_ONLY);
    t.members = ["alice", "bob", "carol"].map(String::from).to_vec();
    t
}

/// Adopts `t` as `name` with the approval of everybody in `signers`.
fn pass(w: &World, name: &str, t: &Terms, signers: &[&str]) {
    w.propose("alice", name, t, w.now() + 20 * 86_400).unwrap();
    for m in signers {
        w.m().approve(&w.addr(m), &w.hash(name));
    }
    activate(w, name).unwrap();
}

/// Dave holds shares and has signed the version that leaves him out.
fn dave_left_out(w: &World) {
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.deposit("dave", USDC, 100 * UNIT).unwrap();
    pass(w, "mandate-2", &three(), &["alice", "bob", "carol", "dave"]);
}

// ---- mandate approval rules ----

#[test]
fn every_proposed_member_must_approve() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let t = Terms::new(mode::USDC_ONLY);
    w.propose("alice", "one", &t, w.now() + 100).unwrap();
    assert_eq!(activate(&w, "one"), Err("MissingApproval"));
    for m in &t.members[..t.members.len() - 1] {
        w.m().approve(&w.addr(m), &w.hash("one"));
        assert_eq!(activate(&w, "one"), Err("MissingApproval"));
    }
    w.m()
        .approve(&w.addr(t.members.last().unwrap()), &w.hash("one"));
    assert_eq!(activate(&w, "one"), Ok(()));
}

#[test]
fn only_a_member_proposes() {
    let w = group(mode::USDC_ONLY);
    let t = Terms::new(mode::USDC_ONLY);
    assert_eq!(
        w.propose("mallory", "two", &t, w.now() + 100),
        Err("NotMember")
    );
}

#[test]
fn the_first_terms_name_exactly_the_founders() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    assert_eq!(
        w.propose("alice", "one", &three(), w.now() + 100),
        Err("BadParams")
    );
}

#[test]
fn nothing_is_approved_or_activated_from_the_approval_deadline_on() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let t = Terms::new(mode::USDC_ONLY);
    let deadline = w.now() + 100;
    w.propose("alice", "one", &t, deadline).unwrap();
    let (last, first) = t.members.split_last().unwrap();
    for m in first {
        w.m().approve(&w.addr(m), &w.hash("one"));
    }
    w.at(deadline);
    assert_eq!(
        outcome(w.m().try_approve(&w.addr(last), &w.hash("one"))),
        Err("DeadlinePassed")
    );
    w.at(deadline - 1);
    w.m().approve(&w.addr(last), &w.hash("one"));
    w.at(deadline);
    assert_eq!(activate(&w, "one"), Err("DeadlinePassed"));
}

#[test]
fn terms_for_another_network_are_refused() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let mut p = w.params(&Terms::new(mode::USDC_ONLY), 1, w.now() + 100);
    p.network_id = BytesN::from_array(&w.env, &[1; 32]);
    assert_eq!(
        outcome(w.m().try_propose(&w.addr("alice"), &p)),
        Err("BadBinding")
    );
}

#[test]
fn a_voters_pause_discards_the_open_proposal() {
    let w = group(mode::USDC_ONLY);
    w.propose("alice", "two", &Terms::new(mode::USDC_ONLY), w.now() + 100)
        .unwrap();
    w.m().pause(&w.addr("bob"));
    assert!(w.m().proposal().is_none());
    assert_eq!(activate(&w, "two"), Err("NoProposal"));
}

// ---- authority ----

#[test]
fn only_the_agent_opens_a_root_and_only_once() {
    let w = group(mode::USDC_ONLY);
    assert_eq!(
        outcome(w.a().try_open_root(&w.addr("mallory"), &USDC)),
        Err("NotAgent")
    );
    assert!(w.a().try_open_root(&w.agent, &USDC).is_ok());
    assert_eq!(
        outcome(w.a().try_open_root(&w.agent, &USDC)),
        Err("RootExists")
    );
}

#[test]
fn a_revoked_lease_spends_nothing() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let lease = w.lease(USDC);
    w.a().revoke(&w.addr("bob"), &lease);
    assert_eq!(w.supply("p", USDC, UNIT), Err("LeaseDead"));
}

#[test]
fn a_ticket_for_other_terms_is_stale() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let mut t = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    t.epoch += 1;
    assert_eq!(w.exec(&t), Err("StaleMandate"));
    t.epoch -= 1;
    t.mandate_hash = BytesN::from_array(&w.env, &[3; 32]);
    assert_eq!(w.exec(&t), Err("StaleMandate"));
}

// ---- vault ----

#[test]
fn a_payout_waits_for_an_open_proposal_and_needs_the_members_signature() {
    let w = group(mode::USDC_ONLY);
    dave_left_out(&w);
    // A version dave does not sign, passed over him, and the wait after it.
    w.propose("alice", "mandate-3", &three(), w.now() + 20 * 86_400)
        .unwrap();
    for m in ["alice", "bob", "carol"] {
        w.m().approve(&w.addr(m), &w.hash("mandate-3"));
    }
    w.at(w.now() + 7 * 86_400);
    activate(&w, "mandate-3").unwrap();
    w.at(w.now() + 7 * 86_400);
    let (alice, dave) = (w.addr("alice"), w.addr("dave"));

    // A proposal that names him again protects him while it can still be approved.
    let deadline = w.now() + 100;
    w.propose("bob", "back", &Terms::new(mode::USDC_ONLY), deadline)
        .unwrap();
    assert_eq!(
        outcome(w.v().try_pay_out_former(&alice, &dave)),
        Err("NotFormerHolder")
    );
    w.at(deadline);

    w.env.set_auths(&[]);
    assert!(w.v().try_pay_out_former(&alice, &dave).is_err());
    assert_eq!(w.v().shares(&dave), 100 * UNIT);
    w.env.mock_all_auths();
    assert_eq!(w.v().pay_out_former(&alice, &dave), (100 * UNIT, 0));
}

#[test]
fn a_queued_exit_is_not_processed_below_its_minimum() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let alice = w.addr("alice");
    let id = w.key();
    w.v().request_redeem(
        &alice,
        &(10 * UNIT),
        &(10 * UNIT + 1),
        &0,
        &(w.now() + 100),
        &id,
    );
    assert_eq!(
        outcome(w.v().try_process_redemption(&alice, &id)),
        Err("MinOut")
    );
    assert_eq!(w.v().shares(&alice), 100 * UNIT);
}

#[test]
fn an_earmark_above_the_claim_is_released_after_a_loss() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    w.deposit("bob", USDC, 1_000 * UNIT).unwrap();
    w.supply("p", USDC, 1_600 * UNIT).unwrap();
    let alice = w.addr("alice");
    let id = w.key();
    w.v()
        .request_redeem(&alice, &(1_000 * UNIT), &0, &0, &(w.now() + 1_000), &id);
    w.v().unwind_for_exit(&alice, &id, &w.pools["p"], &USDC);
    let before = w.v().book().earmarked.get_unchecked(0);
    let pool = w.pools["p"].clone();
    set_rate(&w, &pool, USDC, w.pool_b_rate(&pool, USDC) / 10);
    let (freed, _) = w.v().release_excess(&alice, &id);
    assert!(freed > 0);
    assert_eq!(w.v().book().earmarked.get_unchecked(0), before - freed);
}

#[test]
fn a_member_who_forfeits_the_cash_is_not_paid_from_it() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 1_800 * UNIT).unwrap();
    w.deposit("bob", USDC, 200 * UNIT).unwrap();
    w.supply("p", USDC, 1_600 * UNIT).unwrap();
    let pool = w.pools["p"].clone();
    w.burn_from(USDC, &pool, w.balance(USDC, &pool));
    let forfeit = vec![&w.env, Leg::Free(0)];
    assert_eq!(
        outcome(w.v().try_redeem_in_kind(
            &w.addr("bob"),
            &(100 * UNIT),
            &0,
            &0,
            &forfeit,
            &w.key()
        )),
        Err("InsufficientLiquidity")
    );
}

#[test]
fn a_short_payment_on_exit_is_never_made_up_from_others_cash() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.deposit("bob", USDC, 100 * UNIT).unwrap();
    w.supply("p", USDC, 80 * UNIT).unwrap();
    w.pool("p").set_push_override(&UNIT);
    assert_eq!(w.exit("alice", 100 * UNIT), Err("TransferMismatch"));
    assert_eq!(w.v().shares(&w.addr("alice")), 100 * UNIT);
}

// ---- priced deposits ----

#[test]
fn the_member_and_group_caps_of_the_period_hold() {
    let mut t = Terms::new(mode::MIXED);
    let price = t.price.as_mut().unwrap();
    price.op.amount = 150 * UNIT;
    price.member.amount = 150 * UNIT;
    price.period.amount = 250 * UNIT;
    let w = World::active(&Setup::new(mode::MIXED), &t);
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    assert!(w.deposit("bob", USDC, 100 * UNIT).is_ok());
    assert_eq!(w.deposit("bob", USDC, 100 * UNIT), Err("PricedCap"));
    assert!(w.deposit("carol", USDC, 100 * UNIT).is_ok());
    assert_eq!(w.deposit("dave", USDC, 100 * UNIT), Err("PricedCap"));
}

#[test]
fn a_priced_deposit_may_not_push_the_xlm_share_past_its_bound() {
    let mut t = Terms::new(mode::MIXED);
    t.price.as_mut().unwrap().xlm_max_bps = 5_300;
    let w = World::active(&Setup::new(mode::MIXED), &t);
    // Half and half at 0.25 USDC per XLM.
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    assert_eq!(w.deposit("bob", XLM, 600 * UNIT), Err("Weight"));
    assert!(w.deposit("bob", XLM, 400 * UNIT).is_ok());
    // Towards the bound is always allowed.
    assert!(w.deposit("carol", USDC, 100 * UNIT).is_ok());
}
