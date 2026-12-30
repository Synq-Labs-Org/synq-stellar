//! The open exit shows the nullifier secret `nk` to everybody. These are what
//! a stranger could then try against the same owner's other notes.
use private_circuit::{
    sig, transact::Transact, wallet::{self, Keys, Spend}, Fr, JubjubScalar,
};
use private_tests::*;
use ark_std::rand::{rngs::StdRng, SeedableRng};

/// Ann has two notes; she takes the first out in the open, showing `nk`.
/// Bob paid her the second, so he knows its rho; its position is public.
fn after_an_exit() -> (World, Wallet, private_circuit::wallet::Note) {
    let mut w = World::new();
    let ann = Wallet::new(1);
    w.fund(&Wallet::new(9), XLM, 1000 * UNIT, 900);
    let first = w.fund(&ann, XLM, 5 * UNIT, 10);
    let second = w.fund(&ann, XLM, 100 * UNIT, 11);
    let x = w.exit(&ann, XLM, &first, &w.somebody());
    w.try_exit(&x).unwrap().unwrap();
    (w, ann, second)
}

/// The nullifier the circuit under test gives a dummy. With `weak-dummy-tag`
/// (the rule as first written) it is the same as a note's, and the first test
/// below must then fail.
fn dummy_nf(nk: Fr, rho: Fr) -> Fr {
    if cfg!(feature = "weak-dummy-tag") {
        wallet::nullifier(nk, rho, 0)
    } else {
        wallet::dummy_nullifier(nk, rho, 0)
    }
}

/// The stranger's own signing and exit keys with Ann's `nk`.
fn stranger_with(ann: &Wallet) -> Wallet {
    let mut s = Wallet::new(66);
    s.keys = Keys { nk: ann.keys.nk, ..s.keys };
    s
}

/// A dummy input carrying the rho and position of Ann's note, proven with the
/// stranger's own key: it must not record the note's nullifier.
#[test]
fn a_stranger_cannot_mark_a_note_spent_with_a_dummy_input() {
    let (mut w, ann, note) = after_an_exit();
    // A second note of hers, so her spend below needs no dummy.
    let other = w.fund(&ann, XLM, UNIT, 12);
    let stranger = stranger_with(&ann);
    let side = w.side(0, None);
    // Start from an honest spend of two dummies and aim the first at the note.
    let mut t: Transact = w.witness(&stranger, XLM, [None, None], [(0, stranger.oc(1)), (0, stranger.oc(2))], 0, &side);
    let target = wallet::nullifier(ann.keys.nk, note.rho, note.position);
    t.inputs[0].rho = note.rho;
    t.inputs[0].position = f(note.position);
    t.public[1] = target;
    t.public[2] = dummy_nf(ann.keys.nk, t.inputs[1].rho);
    resign(&mut t, stranger.keys.sk);
    let possible = satisfied(&t);
    let call = call_of(&w.e, &t, side);
    match w.client().try_transact(&call) {
        Ok(_) => w.follow(&[&call]),
        other => refused(other, Error::BadProof),
    }
    // What matters: Ann can still spend her note.
    let home = w.somebody();
    let side = w.side(0, Some(home.clone()));
    let mine = w.spend(&ann, XLM, [Some(w.fresh(note)), Some(w.fresh(other))], [(0, ann.oc(2)), (0, ann.oc(3))], 101 * UNIT, side);
    let result = w.client().try_transact(&mine);
    assert!(matches!(result, Ok(Ok(_))), "Ann's own note is gone: {result:?}");
    assert_eq!(w.balance(XLM, &home), 101 * UNIT as i128);
    assert!(!possible);

    // The honest form of the same dummy is allowed, and records another value.
    if !cfg!(feature = "weak-dummy-tag") {
        assert_ne!(wallet::dummy_nullifier(ann.keys.nk, note.rho, note.position), target);
    }
}

/// A note above zero whose owner id is Ann's `nk` with the stranger's own
/// keys, using Ann's rho: its position differs, so its nullifier does too.
#[test]
fn a_strangers_own_note_with_the_same_nk_and_rho_harms_nothing() {
    let (mut w, ann, note) = after_an_exit();
    let stranger = stranger_with(&ann);
    assert_ne!(stranger.owner(), ann.owner());
    // Same rho as Ann's note (11), once spent privately and once by the exit.
    let one = w.fund(&stranger, XLM, 7 * UNIT, 11);
    let two = w.fund(&stranger, XLM, 8 * UNIT, 11);
    let three = w.fund(&stranger, XLM, 9 * UNIT, 11);
    let side = w.side(0, Some(w.somebody()));
    let call = w.spend(&stranger, XLM, [Some(w.fresh(one)), Some(w.fresh(three))], [(0, stranger.oc(1)), (0, stranger.oc(2))], 16 * UNIT, side);
    w.send(&call);
    let x = w.exit(&stranger, XLM, &two, &w.somebody());
    w.try_exit(&x).unwrap().unwrap();
    for spent in [one.position, two.position, three.position] {
        assert_ne!(
            wallet::nullifier(ann.keys.nk, note.rho, spent),
            wallet::nullifier(ann.keys.nk, note.rho, note.position)
        );
    }
    let x = w.exit(&ann, XLM, &note, &w.somebody());
    w.try_exit(&x).unwrap().unwrap();
}

/// Knowing `nk`, rho and position is not enough to take the note.
#[test]
fn a_stranger_cannot_spend_the_note_with_the_leaked_nk() {
    let (w, ann, note) = after_an_exit();
    let stranger = stranger_with(&ann);
    let mut rng = StdRng::seed_from_u64(3);
    let spend = Spend {
        keys: stranger.keys,
        asset: XLM,
        inputs: [Some(w.fresh(note)), None],
        outputs: [(100 * UNIT, stranger.oc(1)), (0, stranger.oc(2))],
        pub_out: 0,
        pub_asset: XLM,
        root: w.root(),
        ext: Fr::from(1u64),
    };
    assert!(spend.build(&mut rng).is_err(), "not the stranger's note");
    // With Ann's public signing key too, there is still no signature of hers.
    let mine = Spend { keys: ann.keys, outputs: spend.outputs, ..spend };
    let mut t = mine.build(&mut rng).unwrap();
    t.sig = sig::sign(stranger.keys.sk, JubjubScalar::from(5u64), wallet::message(&t.public));
    assert!(!satisfied(&t));
    let x = w.exit(&stranger, XLM, &note, &w.somebody());
    assert!(w.try_exit(&x).is_err());
}
