//! Deposit receiver: real receiver, vault and Stellar Asset Contract; no external signature reaches
//! `finalize` or `recover`.

use soroban_sdk::{testutils::Address as _, Address};
use sync_common::Intent;
use sync_deposit_receiver::{DepositReceiver, DepositReceiverClient};
use sync_tests::*;

pub struct Receiver {
    pub address: Address,
    pub recovery: Address,
    pub intent: Intent,
}

impl Receiver {
    /// A receiver for member 0, not yet registered.
    pub fn unregistered(h: &H, max: i128) -> Receiver {
        let address = Address::generate(&h.env);
        let recovery = Address::generate(&h.env);
        let intent = h.intent(&h.members[0], &address, max);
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
        Receiver {
            address,
            recovery,
            intent,
        }
    }
    pub fn new(h: &H, max: i128) -> Receiver {
        let r = Receiver::unregistered(h, max);
        h.register(&r.intent);
        r
    }
    pub fn client<'a>(&self, h: &'a H) -> DepositReceiverClient<'a> {
        DepositReceiverClient::new(&h.env, &self.address)
    }
    pub fn fund(&self, h: &H, amount: i128) {
        h.donate(&h.outsider, &self.address, amount);
    }
}

#[test]
fn receiver_finalize_credits_member_once_and_returns_excess() {
    let h = H::new();
    let r = Receiver::new(&h, 100 * UNIT);
    r.fund(&h, 130 * UNIT);
    h.no_auth();
    // Quarantined while the intent is live.
    assert_eq!(code(r.client(&h).try_recover()), 405);
    assert_eq!(r.client(&h).finalize(), 100 * UNIT);
    assert_eq!(h.v().shares(&h.members[0]), 100 * UNIT);
    assert_eq!(h.val().idle, 100 * UNIT);
    assert_eq!(h.balance(&r.address), 30 * UNIT);
    assert!(!h.v().intent_live(&r.intent.id));
    h.no_auth();
    assert_eq!(r.client(&h).recover(), 30 * UNIT);
    assert_eq!(h.balance(&r.recovery), 30 * UNIT);
    // A late arrival is returned too.
    r.fund(&h, UNIT);
    h.no_auth();
    r.client(&h).recover();
    assert_eq!(h.balance(&r.recovery), 31 * UNIT);
    assert_eq!(code(r.client(&h).try_recover()), 404);
}

#[test]
fn receiver_recover_after_expiry_pause_or_new_mandate() {
    for case in 0..3 {
        let h = H::new();
        let r = Receiver::new(&h, 100 * UNIT);
        r.fund(&h, 100 * UNIT);
        match case {
            0 => h.advance(5_000),
            1 => h.pause(&h.members[1]),
            _ => {
                h.activate(&h.params(2));
            }
        }
        h.no_auth();
        assert!(r.client(&h).try_finalize().is_err());
        assert_eq!(h.v().shares(&h.members[0]), 0);
        assert_eq!(r.client(&h).recover(), 100 * UNIT);
        assert_eq!(h.balance(&r.recovery), 100 * UNIT);
    }
}

#[test]
fn receiver_unregistered_or_hijacked_intent_only_pays_recovery() {
    let h = H::new();
    let r = Receiver::unregistered(&h, 100 * UNIT);
    r.fund(&h, 100 * UNIT);
    h.no_auth();
    assert_eq!(code(r.client(&h).try_finalize()), 402);
    // Another member registers the same id towards themselves.
    let mut squat = r.intent.clone();
    squat.member = h.members[1].clone();
    squat.receiver = h.members[1].clone();
    h.register(&squat);
    h.no_auth();
    assert_eq!(code(r.client(&h).try_finalize()), 403);
    r.client(&h).recover();
    assert_eq!(h.balance(&r.recovery), 100 * UNIT);
}

#[test]
fn receiver_deposit_from_checks_receiver_amount_and_single_use() {
    let h = H::new();
    let r = Receiver::new(&h, 100 * UNIT);
    // Only the registered receiver, with its own authority.
    h.auth_paying(
        &h.outsider,
        &h.vault,
        "deposit_from",
        soroban_sdk::IntoVal::into_val(&(h.outsider.clone(), r.intent.id.clone(), UNIT), &h.env),
        &h.vault,
        UNIT,
    );
    assert_eq!(
        code(h.v().try_deposit_from(&h.outsider, &r.intent.id, &UNIT)),
        319
    );
    h.no_auth();
    assert_auth_failure(h.v().try_deposit_from(&r.address, &r.intent.id, &UNIT));
    assert_eq!(h.v().shares(&h.members[0]), 0);
    // A plain account receiver: amount bound and single use.
    let i = h.intent(&h.members[1], &h.outsider, 10 * UNIT);
    h.register(&i);
    let pay = |amount: i128| {
        h.auth_paying(
            &h.outsider,
            &h.vault,
            "deposit_from",
            soroban_sdk::IntoVal::into_val(&(h.outsider.clone(), i.id.clone(), amount), &h.env),
            &h.vault,
            amount,
        );
        h.v().try_deposit_from(&h.outsider, &i.id, &amount)
    };
    assert_eq!(code(pay(10 * UNIT + 1)), 311);
    assert_eq!(pay(10 * UNIT).unwrap().unwrap(), 10 * UNIT);
    assert_eq!(code(pay(UNIT)), 320);
    assert_eq!(h.v().shares(&h.members[1]), 10 * UNIT);
}

#[test]
fn receiver_register_intent_rules() {
    let h = H::new();
    let i = h.intent(&h.members[0], &h.outsider, UNIT);
    h.register(&i);
    h.auth(
        &h.members[0],
        &h.vault,
        "register_intent",
        soroban_sdk::IntoVal::into_val(&(i.clone(),), &h.env),
    );
    assert_eq!(code(h.v().try_register_intent(&i)), 317);
    let bad = h.intent(&h.outsider, &h.outsider, UNIT);
    h.auth(
        &h.outsider,
        &h.vault,
        "register_intent",
        soroban_sdk::IntoVal::into_val(&(bad.clone(),), &h.env),
    );
    assert_eq!(code(h.v().try_register_intent(&bad)), 302);
    // The intent cannot be registered in another member's name.
    let forged = h.intent(&h.members[1], &h.outsider, UNIT);
    h.auth(
        &h.members[0],
        &h.vault,
        "register_intent",
        soroban_sdk::IntoVal::into_val(&(forged.clone(),), &h.env),
    );
    assert_auth_failure(h.v().try_register_intent(&forged));
}
