//! What `transact` refuses. Each test fails when its one protection is taken
//! away (scripts/check-removed.sh).
use private_circuit::wallet::{self, Note};
use private_tests::*;
use soroban_sdk::{
    testutils::Ledger, BytesN, IntoVal, Symbol, TryFromVal, Val, Vec as SVec,
};

#[test]
fn the_same_call_again_is_refused() {
    let mut o = one();
    let call = o.call(10 * UNIT, o.w.side(0, Some(o.w.somebody())));
    o.w.send(&call);
    refused(o.w.client().try_transact(&call), Error::AlreadySpent);
}

#[test]
fn the_same_note_in_both_inputs_is_refused() {
    let o = one();
    let n = o.w.fresh(o.note);
    let home = o.w.somebody();
    let side = o.w.side(0, Some(home));
    let call = o.w.spend(&o.ann, XLM, [Some(n), Some(n)], [(0, o.ann.oc(2)), (0, o.ann.oc(3))], 200 * UNIT, side);
    refused(o.w.client().try_transact(&call), Error::AlreadySpent);
}

#[test]
fn a_spent_note_cannot_be_spent_with_a_new_proof() {
    let mut o = one();
    let call = o.call(0, o.w.side(0, None));
    o.w.send(&call);
    let again = o.call(0, o.w.side(0, None));
    refused(o.w.client().try_transact(&again), Error::AlreadySpent);
}

/// A second spelling of a nullifier must not be a second nullifier.
#[test]
fn every_input_plus_the_field_size_is_refused() {
    let o = one();
    let call = o.call(10 * UNIT, o.w.side(0, Some(o.w.somebody())));
    for i in 0..7 {
        for times in [1, 2] {
            let Some(v) = plus_r(&o.w.e, &call.inputs.get_unchecked(i), times) else {
                assert_eq!(times, 2, "one field size always fits");
                continue;
            };
            let mut bad = call.clone();
            bad.inputs.set(i, v);
            refused(o.w.client().try_transact(&bad), Error::NotBelowField);
        }
        for v in too_big(&o.w.e) {
            let mut bad = call.clone();
            bad.inputs.set(i, v);
            refused(o.w.client().try_transact(&bad), Error::NotBelowField);
        }
    }
}

/// The double spend itself: a note paid out, then the same proof with other
/// spellings of its nullifiers.
#[test]
fn a_replay_with_respelled_nullifiers_pays_nothing() {
    let mut o = one();
    let home = o.w.somebody();
    let call = o.call(100 * UNIT, o.w.side(0, Some(home.clone())));
    o.w.send(&call);
    let mut again = call.clone();
    for i in [1, 2] {
        again.inputs.set(i, plus_r(&o.w.e, &call.inputs.get_unchecked(i), 1).unwrap());
    }
    refused(o.w.client().try_transact(&again), Error::NotBelowField);
    assert_eq!(o.w.balance(XLM, &home), 100 * UNIT as i128);
}

#[test]
fn every_input_plus_2_to_128_is_refused() {
    let o = one();
    let call = o.call(10 * UNIT, o.w.side(0, Some(o.w.somebody())));
    for i in 0..7 {
        let mut bad = call.clone();
        bad.inputs.set(i, plus_2_128(&o.w.e, &call.inputs.get_unchecked(i)).unwrap_or_else(|| too_big(&o.w.e)[1].clone()));
        assert!(o.w.client().try_transact(&bad).is_err(), "input {i} + 2^128 accepted");
    }
}

/// A value the prover may choose, of which a careless contract reads only a
/// part. The proof is genuine; only reading all 32 bytes refuses it.
#[test]
fn a_public_asset_wider_than_its_type_is_refused_even_with_its_own_proof() {
    let o = one();
    for extra in [f(1 << 32), f(1 << 32) * f(1 << 32), f(1 << 32) * f(1 << 32) * f(1 << 32) * f(1 << 32)] {
        let side = o.w.side(0, None);
        let mut w = o.witness(0, &side);
        w.public[6] = f(XLM) + extra;
        resign(&mut w, o.ann.keys.sk);
        assert!(satisfied(&w));
        let call = call_of(&o.w.e, &w, side);
        refused(o.w.client().try_transact(&call), Error::NumberTooLarge);
    }
}

#[test]
fn changed_side_data_is_refused() {
    let mut o = one();
    let side = o.w.side(UNIT, Some(o.w.somebody()));
    let call = o.call(10 * UNIT, side);
    let thief = o.w.somebody();
    let e = o.w.e.clone();
    type Edit<'a> = Box<dyn Fn(&mut Side) + 'a>;
    let edits: Vec<(&str, Edit)> = vec![
        ("recipient", Box::new(|s| s.recipient = Some(thief.clone()))),
        ("relayer", Box::new(|s| s.relayer = Some(thief.clone()))),
        ("fee", Box::new(|s| s.fee = 9 * UNIT)),
        ("deadline", Box::new(|s| s.deadline += 1_000_000)),
        ("sealed", Box::new(|s| s.sealed.set(1, sealed(&e, 99)))),
        ("sealed order", Box::new(|s| {
            let first = s.sealed.pop_front_unchecked();
            s.sealed.push_back(first);
        })),
    ];
    for (name, edit) in edits {
        let mut bad = call.clone();
        edit(&mut bad.side);
        println!("changed {name}");
        refused(o.w.client().try_transact(&bad), Error::BadProof);
    }
    o.w.send(&call);
}

#[test]
fn a_proof_for_one_pool_is_refused_by_another() {
    let o = one();
    let call = o.call(0, o.w.side(0, None));
    // A second pool with the same key, tokens and history.
    let mut other = o.w.twin();
    other.fund(&Wallet::new(9), XLM, 1000 * UNIT, 900);
    other.fund(&o.ann, XLM, 100 * UNIT, 11);
    assert_eq!(other.client().root(), o.w.client().root());
    refused(other.client().try_transact(&call), Error::BadProof);
}

#[test]
fn a_proof_for_one_network_is_refused_on_another() {
    let mut o = one();
    let call = o.call(0, o.w.side(0, None));
    o.w.e.ledger().with_mut(|l| l.network_id = [8; 32]);
    refused(o.w.client().try_transact(&call), Error::BadProof);
    o.w.e.ledger().with_mut(|l| l.network_id = [7; 32]);
    o.w.send(&call);
}

#[test]
fn an_expired_spend_is_refused() {
    let o = one();
    let call = o.call(0, o.w.side(0, None));
    o.w.e.ledger().with_mut(|l| l.timestamp = NOW + 601);
    refused(o.w.client().try_transact(&call), Error::Expired);
    o.w.e.ledger().with_mut(|l| l.timestamp = NOW + 600);
    o.w.client().transact(&call);
}

/// Money from nothing: a note that is in a tree of the spender's own making.
#[test]
fn a_note_that_is_not_in_the_pool_is_refused() {
    let mut o = one();
    let thief = Wallet::new(5);
    let real = o.w.leaves.clone();
    o.w.leaves.push(wallet::leaf(XLM, 500 * UNIT, thief.oc(1)));
    let fake = o.w.made(2, 500 * UNIT, 1);
    let home = o.w.somebody();
    let side = o.w.side(0, Some(home.clone()));
    let call = o.w.spend(&thief, XLM, [Some(fake), None], [(0, thief.oc(2)), (0, thief.oc(3))], 500 * UNIT, side);
    o.w.leaves = real;
    refused(o.w.client().try_transact(&call), Error::UnknownRoot);
    assert_eq!(o.w.balance(XLM, &home), 0);
}

#[test]
fn a_root_is_forgotten_after_128_newer_ones() {
    let mut o = one();
    let early = o.call(0, o.w.side(0, None));
    let root = o.w.client().root();
    for i in 0..127 {
        o.w.fund(&Wallet::new(9), XLM, UNIT, 2000 + i);
    }
    assert!(o.w.client().known_root(&root), "127 newer roots: still known");
    o.w.fund(&Wallet::new(9), XLM, UNIT, 5000);
    assert!(!o.w.client().known_root(&root), "128 newer roots: gone");
    refused(o.w.client().try_transact(&early), Error::UnknownRoot);
    let late = o.call(0, o.w.side(0, None));
    o.w.send(&late);
}

/// A false statement with a proof that cannot check.
#[test]
fn a_bad_proof_is_refused() {
    let o = one();
    let side = o.w.side(0, Some(o.w.somebody()));
    let mut w = o.witness(100 * UNIT, &side);
    // Ask for ten times the note.
    w.public[5] = f(1000 * UNIT);
    resign(&mut w, o.ann.keys.sk);
    assert!(!satisfied(&w));
    let call = call_of(&o.w.e, &w, side);
    refused(o.w.client().try_transact(&call), Error::BadProof);
    // And a proof borrowed from another spend.
    let good = o.call(0, o.w.side(0, None));
    let mut borrowed = o.call(0, o.w.side(0, None));
    borrowed.inputs = good.inputs.clone();
    borrowed.proof = o.call(10 * UNIT, o.w.side(0, Some(o.w.somebody()))).proof;
    refused(o.w.client().try_transact(&borrowed), Error::BadProof);
}

/// The relayer's fee comes out of what the spender takes out, never more: the
/// rest would be other people's money.
#[test]
fn a_fee_above_the_public_amount_is_refused() {
    let o = one();
    let side = o.w.side(500 * UNIT, Some(o.w.somebody()));
    let relayer = side.relayer.clone().unwrap();
    let call = o.call(UNIT, side);
    refused(o.w.client().try_transact(&call), Error::FeeAboveAmount);
    // Also with nothing taken out.
    let call = o.call(0, o.w.side(500 * UNIT, None));
    refused(o.w.client().try_transact(&call), Error::FeeAboveAmount);
    assert_eq!(o.w.balance(XLM, &relayer), 0);
}

#[test]
fn a_payout_needs_somebody_to_pay_and_never_the_pool() {
    let o = one();
    let call = o.call(UNIT, o.w.side(0, None));
    refused(o.w.client().try_transact(&call), Error::NoRecipient);
    let mut side = o.w.side(UNIT, Some(o.w.somebody()));
    side.relayer = None;
    refused(o.w.client().try_transact(&o.call(2 * UNIT, side)), Error::NoRelayer);
    let side = o.w.side(0, Some(o.w.pool.clone()));
    refused(o.w.client().try_transact(&o.call(UNIT, side)), Error::PayToSelf);
    let mut side = o.w.side(UNIT, Some(o.w.somebody()));
    side.relayer = Some(o.w.pool.clone());
    refused(o.w.client().try_transact(&o.call(2 * UNIT, side)), Error::PayToSelf);
}

/// Cannot happen while the circuit holds; the pool still will not go below zero.
#[test]
fn the_total_of_an_asset_never_goes_below_zero() {
    let o = one();
    o.w.e.as_contract(&o.w.pool, || {
        o.w.e.storage().instance().set(&private_pool::Key::Total(1), &5i128);
    });
    let side = o.w.side(0, Some(o.w.somebody()));
    refused(o.w.client().try_transact(&o.call(UNIT, side)), Error::TotalTooLow);
}

#[test]
fn a_call_needs_seven_inputs_and_two_sealed_messages() {
    let o = one();
    let call = o.call(0, o.w.side(0, None));
    let mut bad = call.clone();
    bad.inputs.pop_back();
    refused(o.w.client().try_transact(&bad), Error::InputCount);
    let mut bad = call.clone();
    bad.inputs.push_back(call.inputs.get_unchecked(0));
    refused(o.w.client().try_transact(&bad), Error::InputCount);
    // One or three sealed messages, honestly proven.
    for n in [1u32, 3] {
        let mut side = o.w.side(0, None);
        side.sealed = SVec::new(&o.w.e);
        for i in 0..n {
            side.sealed.push_back(sealed(&o.w.e, i as u8));
        }
        refused(o.w.client().try_transact(&o.call(0, side)), Error::SealedCount);
    }
}

/// A sealed message is 176 bytes: a shorter one is not even a call.
#[test]
fn a_sealed_message_of_another_length_is_refused() {
    let o = one();
    let e = &o.w.e;
    let from = o.w.somebody();
    o.w.mint(XLM, &from, 100);
    for n in [0usize, 175, 177] {
        let short = soroban_sdk::Bytes::from_slice(e, &vec![1u8; n]);
        let args: SVec<Val> = SVec::from_array(
            e,
            [from.into_val(e), 1u32.into_val(e), 100u64.into_val(e), be(e, f(5)).into_val(e), short.into_val(e)],
        );
        let r = e.try_invoke_contract::<u32, soroban_sdk::Error>(&o.w.pool, &Symbol::new(e, "pay_in"), args);
        assert!(r.is_err(), "{n} bytes accepted");
    }
    let note = o.w.client().note(&1);
    let back = BytesN::<176>::try_from_val(e, &note.sealed.to_val()).unwrap();
    assert_eq!(back, sealed(e, 11), "all 176 bytes are kept");
}

/// A dummy spend moves nothing, and each dummy has its own nullifier.
#[test]
fn a_spend_of_two_dummies_moves_nothing() {
    let mut o = one();
    let stranger = Wallet::new(6);
    let call = o.w.spend(&stranger, XLM, [None, None], [(0, stranger.oc(1)), (0, stranger.oc(2))], 0, o.w.side(0, None));
    o.w.send(&call);
    assert_eq!(o.w.total(XLM), 1100 * UNIT as i128);
    // A zero-amount "note" given as an input is treated as a dummy.
    let empty = Note { amount: 0, rho: f(1), position: 0, path: [f(0); PATH] };
    let call = o.w.spend(&stranger, XLM, [Some(empty), None], [(0, stranger.oc(1)), (0, stranger.oc(2))], 0, o.w.side(0, None));
    o.w.send(&call);
}

/// An archived nullifier must never read as "not spent".
#[test]
fn a_nullifier_is_still_spent_long_after() {
    let mut o = one();
    let home = o.w.somebody();
    let call = o.call(100 * UNIT, o.w.side(0, Some(home.clone())));
    o.w.send(&call);
    for jump in [20_000, 3_110_400 + 10] {
        o.w.e.ledger().with_mut(|l| l.sequence_number += jump);
        assert!(o.w.client().try_transact(&call).is_err(), "spent twice after {jump} ledgers");
    }
    assert_eq!(o.w.balance(XLM, &home), 100 * UNIT as i128);
}

#[test]
fn notes_and_nullifiers_get_the_longest_life() {
    use soroban_sdk::testutils::storage::Persistent;
    let mut o = one();
    let call = o.call(0, o.w.side(0, None));
    let at = o.w.send(&call);
    o.w.e.as_contract(&o.w.pool, || {
        let s = o.w.e.storage().persistent();
        let max = o.w.e.storage().max_ttl();
        for key in [
            private_pool::Key::Note(at),
            private_pool::Key::Note(at + 1),
            private_pool::Key::Spent(call.inputs.get_unchecked(1)),
            private_pool::Key::Spent(call.inputs.get_unchecked(2)),
            private_pool::Key::Tree,
            private_pool::Key::Roots,
        ] {
            assert!(s.get_ttl(&key) + 17_280 >= max);
        }
    });
}
