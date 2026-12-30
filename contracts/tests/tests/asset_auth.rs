//! Who must sign each call, and that no signature of anyone else will do.

use asset_common::*;
use soroban_sdk::{Address, Vec};
use sync_asset_vault::Leg;
use sync_common::Intent;
use sync_tests::UNIT;

use crate::asset_exits::group;
use crate::asset_world::*;

/// The addresses whose authorisation the last call asked for.
fn signed(w: &World) -> std::vec::Vec<Address> {
    let mut a: std::vec::Vec<Address> = w.env.auths().into_iter().map(|(a, _)| a).collect();
    a.sort();
    a
}

fn only(w: &World, who: &[&Address]) {
    let mut want: std::vec::Vec<Address> = who.iter().map(|a| (*a).clone()).collect();
    want.sort();
    assert_eq!(signed(w), want);
}

#[test]
fn each_vault_call_asks_exactly_its_own_signers() {
    let w = group(mode::USDC_ONLY);
    let (alice, bob, carol) = (w.addr("alice"), w.addr("bob"), w.addr("carol"));
    let (hash, until) = (w.hash("mandate-1"), w.now() + 100);
    let legs: Vec<Leg> = Vec::new(&w.env);

    w.v().deposit(
        &alice,
        &alice,
        &USDC,
        &(100 * UNIT),
        &0,
        &hash,
        &until,
        &w.key(),
        &false,
    );
    only(&w, &[&alice]);
    w.v().deposit(
        &bob,
        &alice,
        &USDC,
        &(100 * UNIT),
        &0,
        &hash,
        &until,
        &w.key(),
        &false,
    );
    only(&w, &[&alice, &bob]);
    w.v()
        .deposit_ratio(&bob, &alice, &UNIT, &0, &0, &hash, &until, &w.key());
    only(&w, &[&alice, &bob]);

    w.supply("p", USDC, 150 * UNIT).unwrap();
    only(&w, &[&w.agent]);
    let id = w.key();
    w.v()
        .request_redeem(&alice, &(150 * UNIT), &0, &0, &until, &id);
    only(&w, &[&alice]);
    w.v().unwind_for_exit(&alice, &id, &w.pools["p"], &USDC);
    only(&w, &[&alice]);
    w.v().release_excess(&alice, &id);
    only(&w, &[]);
    w.v().process_redemption(&alice, &id);
    only(&w, &[]);
    w.v().redeem_in_kind(&alice, &UNIT, &0, &0, &legs, &w.key());
    only(&w, &[&alice]);

    let id = w.key();
    w.v().request_redeem(&alice, &UNIT, &0, &0, &until, &id);
    w.v().cancel_redeem(&alice, &alice, &id);
    only(&w, &[&alice]);

    let nonce = w.key();
    let intent = {
        use soroban_sdk::xdr::ToXdr;
        let mut b = carol.clone().to_xdr(&w.env);
        b.append(&bob.clone().to_xdr(&w.env));
        b.append(&nonce.clone().into());
        Intent {
            id: w.env.crypto().sha256(&b).into(),
            member: carol.clone(),
            receiver: bob.clone(),
            max_amount: 10 * UNIT,
            min_shares: UNIT / 2,
            mandate_hash: hash.clone(),
            expires_at: until,
        }
    };
    w.v().register_intent(&intent, &nonce, &UNIT);
    only(&w, &[&carol]);
    w.v().deposit_from(&bob, &intent.id, &UNIT);
    only(&w, &[&bob]);
    let nonce = w.key();
    let mut second = intent.clone();
    {
        use soroban_sdk::xdr::ToXdr;
        let mut b = carol.clone().to_xdr(&w.env);
        b.append(&bob.clone().to_xdr(&w.env));
        b.append(&nonce.clone().into());
        second.id = w.env.crypto().sha256(&b).into();
    }
    w.v().register_intent(&second, &nonce, &UNIT);
    w.v().cancel_intent(&carol, &second.id);
    only(&w, &[&carol]);

    w.v().keep_alive();
    only(&w, &[]);
}

#[test]
fn each_mandate_and_authority_call_asks_exactly_its_own_signers() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let alice = w.addr("alice");
    let t = Terms::new(mode::USDC_ONLY);
    w.propose("alice", "mandate-1", &t, w.now() + 100).unwrap();
    only(&w, &[&alice]);
    for m in MEMBERS {
        w.m().approve(&w.addr(m), &w.hash("mandate-1"));
        only(&w, &[&w.addr(m)]);
    }
    w.m().activate(&w.hash("mandate-1"));
    only(&w, &[]);
    let lease = w.a().open_root(&w.agent, &USDC);
    only(&w, &[&w.agent]);
    w.a().revoke(&alice, &lease);
    only(&w, &[&alice]);
    w.m().pause(&alice);
    only(&w, &[&alice]);
    w.m().revoke_agent(&alice);
    only(&w, &[&alice]);
    w.m().keep_alive();
    w.a().keep_alive();
    only(&w, &[]);
}

#[test]
fn nothing_that_moves_value_or_changes_terms_happens_unsigned() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let (alice, bob) = (w.addr("alice"), w.addr("bob"));
    let ticket = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    let params = w.params(&Terms::new(mode::USDC_ONLY), 2, w.now() + 100);
    let (hash, until, id) = (w.hash("mandate-1"), w.now() + 100, w.key());
    let before = w.v().book();
    w.env.set_auths(&[]);
    assert!(w
        .v()
        .try_deposit(&alice, &alice, &USDC, &UNIT, &0, &hash, &until, &id, &false)
        .is_err());
    assert!(w
        .v()
        .try_deposit_ratio(&alice, &alice, &UNIT, &0, &0, &hash, &until, &id)
        .is_err());
    assert!(w
        .v()
        .try_request_redeem(&alice, &UNIT, &0, &0, &until, &id)
        .is_err());
    assert!(w.v().try_pay_out_former(&bob, &alice).is_err());
    assert!(w.v().try_execute(&ticket).is_err());
    // Only the vault can spend a lease.
    assert!(w.a().try_consume(&ticket).is_err());
    assert!(w.a().try_open_root(&w.agent, &XLM).is_err());
    assert!(w.a().try_revoke(&alice, &ticket.lease).is_err());
    assert!(w.m().try_propose(&alice, &params).is_err());
    assert!(w.m().try_pause(&alice).is_err());
    assert!(w.m().try_revoke_agent(&alice).is_err());
    assert_eq!(w.v().book(), before);
    assert_eq!(w.v().shares(&alice), 100 * UNIT);
}
