//! P12-T06, LOCAL_UPSTREAM: the real Mandate, Authority and GroupVault contracts in the Soroban test host. The research
//! purse is an ordinary account that signs whatever it likes; only its own authorization is ever provided.

use soroban_sdk::{testutils::Address as _, Address, BytesN, IntoVal};
use sync_common::{action, Intent};
use sync_tests::*;

struct World {
    h: H,
    purse: Address,
    root: u64,
}

/// A funded vault with member shares, and a purse holding only its own research money.
fn world() -> World {
    let h = H::new();
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    let purse = Address::generate(&h.env);
    h.env.mock_all_auths();
    soroban_sdk::token::StellarAssetClient::new(&h.env, &h.asset).mint(&purse, &(2 * UNIT));
    h.env.set_auths(&[]);
    World { h, purse, root }
}

impl World {
    fn unchanged(&self) {
        let h = &self.h;
        assert_eq!(h.balance(&h.vault), 1_000 * UNIT);
        assert_eq!(h.balance(&self.purse), 2 * UNIT);
        assert_eq!(h.v().shares(&self.purse), 0);
        assert!(h.v().shares(&h.members[0]) > 0);
        assert_eq!(h.v().locked(&h.members[0]), 0);
    }
}

#[test]
fn purse_cannot_move_vault_tokens() {
    let w = world();
    let h = &w.h;
    h.auth(&w.purse, &h.asset, "transfer", (h.vault.clone(), w.purse.clone(), UNIT).into_val(&h.env));
    assert_auth_failure(h.token().try_transfer(&h.vault, &w.purse, &UNIT));
    h.auth(&w.purse, &h.asset, "transfer_from", (w.purse.clone(), h.vault.clone(), w.purse.clone(), UNIT).into_val(&h.env));
    assert!(h.token().try_transfer_from(&w.purse, &h.vault, &w.purse, &UNIT).is_err());
    w.unchanged();
}

#[test]
fn purse_cannot_redeem_or_lock_member_shares() {
    let w = world();
    let h = &w.h;
    let member = h.members[0].clone();
    let deadline = h.env.ledger().timestamp() + 100;
    let shares = h.v().shares(&member);

    h.auth(&w.purse, &h.vault, "request_redeem", (member.clone(), shares, 0i128, deadline).into_val(&h.env));
    assert_auth_failure(h.v().try_request_redeem(&member, &shares, &0, &deadline));

    // Signing as itself: it owns no shares.
    h.auth(&w.purse, &h.vault, "request_redeem", (w.purse.clone(), UNIT, 0i128, deadline).into_val(&h.env));
    assert!(h.v().try_request_redeem(&w.purse, &UNIT, &0, &deadline).is_err());

    // A member's own request cannot be cancelled or unwound by the purse, and executing it pays only the member.
    let id = h.request(&member, shares / 2);
    h.auth(&w.purse, &h.vault, "cancel_redeem", (member.clone(), id).into_val(&h.env));
    assert_auth_failure(h.v().try_cancel_redeem(&member, &id));
    h.auth(&w.purse, &h.vault, "unwind_for_exit", (member.clone(), id, h.pool.clone()).into_val(&h.env));
    assert_auth_failure(h.v().try_unwind_for_exit(&member, &id, &h.pool));
    let member_before = h.balance(&member);
    let out = h.redeem(id);
    assert_eq!(h.balance(&member), member_before + out);
    assert_eq!(h.balance(&w.purse), 2 * UNIT);
}

#[test]
fn purse_cannot_act_as_the_agent() {
    let w = world();
    let h = &w.h;
    let mut t = h.ticket(w.root, action::SUPPLY, UNIT);
    // With the agent's address but the purse's signature.
    h.auth(&w.purse, &h.vault, "execute", (t.clone(),).into_val(&h.env));
    assert_auth_failure(h.v().try_execute(&t));
    // With its own address and signature.
    t.agent = w.purse.clone();
    assert!(h.try_exec(&t).is_err());
    h.auth(&w.purse, &h.authority, "open_root", (w.purse.clone(),).into_val(&h.env));
    assert!(h.a().try_open_root(&w.purse).is_err());
    w.unchanged();
}

#[test]
fn purse_cannot_deposit_for_or_speak_for_a_member() {
    let w = world();
    let h = &w.h;
    let member = h.members[1].clone();
    let q = h.quote();
    let deadline = h.env.ledger().timestamp() + 100;
    let key = h.key();
    h.auth(&w.purse, &h.vault, "deposit", (member.clone(), UNIT, 0i128, key.clone(), h.hash(), deadline, q.clone()).into_val(&h.env));
    assert_auth_failure(h.v().try_deposit(&member, &UNIT, &0, &key, &h.hash(), &deadline, &q));

    let intent = Intent {
        id: BytesN::from_array(&h.env, &[5; 32]),
        member: member.clone(),
        receiver: w.purse.clone(),
        max_amount: UNIT,
        min_shares: 0,
        mandate_hash: h.hash(),
        expires_at: deadline,
    };
    h.auth(&w.purse, &h.vault, "register_intent", (intent.clone(),).into_val(&h.env));
    assert_auth_failure(h.v().try_register_intent(&intent));
    h.auth(&w.purse, &h.vault, "deposit_from", (w.purse.clone(), intent.id.clone(), UNIT).into_val(&h.env));
    assert!(h.v().try_deposit_from(&w.purse, &intent.id, &UNIT).is_err());
    w.unchanged();
}

#[test]
fn purse_is_not_a_member_of_the_mandate() {
    let w = world();
    let h = &w.h;
    let p = h.params(2);
    h.auth(&w.purse, &h.mandate, "propose", (w.purse.clone(), p.clone()).into_val(&h.env));
    assert!(h.m().try_propose(&w.purse, &p).is_err());
    h.auth(&w.purse, &h.mandate, "pause", (w.purse.clone(),).into_val(&h.env));
    assert!(h.m().try_pause(&w.purse).is_err());
    h.auth(&w.purse, &h.mandate, "revoke_agent", (w.purse.clone(),).into_val(&h.env));
    assert!(h.m().try_revoke_agent(&w.purse).is_err());
    w.unchanged();
}
