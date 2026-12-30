//! Every item under "Required negative tests" in the contract ABI. Names start with `neg_`.

use soroban_sdk::{testutils::Address as _, vec, Address, IntoVal};
use sync_common::action;
use sync_tests::*;

fn funded() -> (H, u64) {
    let h = H::new();
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    (h, root)
}

#[test]
fn neg_direct_token_transfer_with_agent_key() {
    let (h, _) = funded();
    h.auth(
        &h.agent,
        &h.asset,
        "transfer",
        (h.vault.clone(), h.agent.clone(), UNIT).into_val(&h.env),
    );
    assert_auth_failure(h.token().try_transfer(&h.vault, &h.agent, &UNIT));
    assert_eq!(h.balance(&h.vault), 1_000 * UNIT);
}

#[test]
fn neg_execute_pool_or_asset_outside_mandate() {
    let (h, root) = funded();
    let rogue = h.env.register(FixturePool, (h.oracle.clone(),));
    FixturePoolClient::new(&h.env, &rogue).add_reserve(&h.asset);
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.pool = rogue;
    assert_eq!(code(h.try_exec(&t)), 220);
    for act in [action::SUPPLY, action::WITHDRAW, action::SUPPLY_COLLATERAL] {
        let mut t = h.ticket(root, act, UNIT);
        t.asset = h.other_asset.clone();
        assert_eq!(code(h.try_exec(&t)), 330);
    }
    assert_eq!(h.val().idle, 1_000 * UNIT);
}

#[test]
fn neg_replayed_nonce() {
    let (h, root) = funded();
    let t = h.ticket(root, action::SUPPLY, UNIT);
    h.exec(&t);
    assert_eq!(code(h.try_exec(&t)), 218);
    // The same nonce with different content is also a replay.
    let mut t2 = h.ticket(root, action::WITHDRAW, UNIT);
    t2.nonce = t.nonce.clone();
    assert_eq!(code(h.try_exec(&t2)), 218);
}

#[test]
fn neg_stale_epoch_and_hash() {
    let (h, root) = funded();
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.epoch += 1;
    assert_eq!(code(h.try_exec(&t)), 215);
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.mandate_hash = t.plan_hash.clone();
    assert_eq!(code(h.try_exec(&t)), 215);
}

#[test]
fn neg_child_wider_than_parent() {
    let (h, root) = funded();
    let p = h.a().lease(&root).unwrap();
    let outside = Address::generate(&h.env);
    let pools = vec![&h.env, outside];
    assert_eq!(
        code(h.try_child(
            &h.agent,
            root,
            &h.outsider,
            action::SUPPLY,
            &pools,
            UNIT,
            UNIT,
            p.expires_at
        )),
        210
    );
    assert_eq!(
        code(h.try_child(
            &h.agent,
            root,
            &h.outsider,
            action::SUPPLY,
            &p.pools,
            p.max_action + 1,
            UNIT,
            p.expires_at
        )),
        210
    );
}

#[test]
fn neg_consume_called_by_non_vault() {
    let (h, root) = funded();
    let t = h.ticket(root, action::SUPPLY, UNIT);
    h.auth(
        &h.agent,
        &h.authority,
        "consume",
        (t.clone(),).into_val(&h.env),
    );
    assert_auth_failure(h.a().try_consume(&t));
    assert_eq!(h.a().lease(&root).unwrap().spent, 0);
}

#[test]
fn neg_approve_by_non_voter() {
    let h = H::with(Opts {
        activate: false,
        ..Opts::default()
    });
    let hash = h.propose(&h.members[0], &h.params(1));
    for who in [&h.outsider, &h.agent] {
        h.auth(
            who,
            &h.mandate,
            "approve",
            (who.clone(), hash.clone()).into_val(&h.env),
        );
        assert_eq!(code(h.m().try_approve(who, &hash)), 109);
    }
    // Non-members cannot propose, pause or revoke either.
    let p = h.params(2);
    h.auth(
        &h.outsider,
        &h.mandate,
        "propose",
        (h.outsider.clone(), p.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_propose(&h.outsider, &p)), 102);
    for m in &h.members {
        h.approve(m, &hash);
    }
    h.no_auth();
    h.m().activate(&hash);
    h.auth(
        &h.outsider,
        &h.mandate,
        "pause",
        (h.outsider.clone(),).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_pause(&h.outsider)), 102);
    h.auth(
        &h.agent,
        &h.mandate,
        "revoke_agent",
        (h.members[0].clone(),).into_val(&h.env),
    );
    assert_auth_failure(h.m().try_revoke_agent(&h.members[0]));
}

#[test]
fn neg_activation_with_one_missing_approval() {
    let h = H::with(Opts {
        activate: false,
        ..Opts::default()
    });
    let hash = h.propose(&h.members[0], &h.params(1));
    for m in h.members.iter().skip(1) {
        h.approve(m, &hash);
    }
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&hash)), 111);
    assert!(h.m().active().is_none());
}

#[test]
fn neg_redeem_of_another_members_shares() {
    let (h, _) = funded();
    let thief = h.members[1].clone();
    let victim = h.members[0].clone();
    assert_eq!(code(h.try_request(&thief, UNIT, 0)), 321);
    let id = h.request(&victim, UNIT);
    h.auth(
        &thief,
        &h.vault,
        "cancel_redeem",
        (thief.clone(), id).into_val(&h.env),
    );
    assert_eq!(code(h.v().try_cancel_redeem(&thief, &id)), 323);
    h.auth(
        &thief,
        &h.vault,
        "cancel_redeem",
        (victim.clone(), id).into_val(&h.env),
    );
    assert_auth_failure(h.v().try_cancel_redeem(&victim, &id));
    assert_eq!(code(h.try_unwind(&thief, id, &h.pool)), 323);
    // Anyone may execute, but only the stored member is paid.
    let (v0, t0) = (h.balance(&victim), h.balance(&thief));
    h.redeem(id);
    assert_eq!(h.balance(&victim), v0 + UNIT);
    assert_eq!(h.balance(&thief), t0);
}

#[test]
fn neg_donation_before_first_deposit() {
    let h = H::new();
    h.donate(&h.outsider, &h.vault, 500 * UNIT);
    let v = h.val();
    assert_eq!((v.idle, v.nav, v.total_shares), (0, 0, 0));
    assert_eq!(h.deposit(&h.members[0], UNIT), UNIT);
    assert_eq!(h.deposit(&h.members[1], 100 * UNIT), 100 * UNIT);
    assert_eq!(h.val().nav, 101 * UNIT);
    // The donation is not spendable by the agent.
    let root = h.open_root();
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 102 * UNIT))),
        325
    );
}

#[test]
fn neg_double_finalize() {
    let h = H::new();
    let r = crate::receiver::Receiver::new(&h, 100 * UNIT);
    r.fund(&h, 100 * UNIT);
    h.no_auth();
    r.client(&h).finalize();
    r.fund(&h, 100 * UNIT);
    h.no_auth();
    assert_eq!(code(r.client(&h).try_finalize()), 401);
    assert_eq!(h.v().shares(&h.members[0]), 100 * UNIT);
}

#[test]
fn neg_borrow_in_ordinary_vault() {
    let (h, root) = funded();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    assert_eq!(code(h.try_exec(&h.ticket(root, action::BORROW, UNIT))), 219);
    assert_eq!(code(h.try_exec(&h.ticket(root, action::REPAY, UNIT))), 219);
    assert_eq!(h.val().debt, 0);
}
