//! What a dishonest prover can try: the witness is set by hand, and the
//! constraints must refuse it. Each rule has a `weak-*` feature that removes
//! it, and then its test here fails (scripts/check-removed.sh).
use ark_ff::{AdditiveGroup, Field, UniformRand};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystem, OptimizationGoal};
use ark_std::rand::{rngs::StdRng, SeedableRng};
use private_circuit::{
    sig,
    transact::Transact,
    wallet::{self, Keys, Note, Spend},
    Fr, JubjubScalar, DEPTH,
};

fn f(v: u64) -> Fr {
    Fr::from(v)
}
fn rng() -> StdRng {
    StdRng::seed_from_u64(7)
}
fn keys(seed: u8) -> Keys {
    Keys::derive(&[seed; 64], &[seed + 1; 64], &[seed + 2; 32])
}

struct World {
    keys: Keys,
    leaves: Vec<Fr>,
    notes: [Note; 2],
}

/// Two notes of asset 1, 600 and 400.
fn world() -> World {
    let keys = keys(1);
    let leaves: Vec<Fr> = [(600u64, 11u64), (400, 12)]
        .iter()
        .map(|(amount, rho)| wallet::leaf(1, *amount, wallet::oc(keys.owner(), f(*rho))))
        .collect();
    let note = |i: usize, amount, rho| Note {
        amount,
        rho: f(rho),
        position: i as u64,
        path: wallet::walk(&leaves, i as u64).1,
    };
    let notes = [note(0, 600, 11), note(1, 400, 12)];
    World { keys, leaves, notes }
}

impl World {
    fn spend(&self, inputs: [Option<Note>; 2], outputs: [u64; 2], pub_out: u64) -> Transact {
        Spend {
            keys: self.keys,
            asset: 1,
            inputs,
            outputs: [(outputs[0], f(21)), (outputs[1], f(22))],
            pub_out,
            pub_asset: 1,
            root: wallet::root(&self.leaves),
            ext: f(99),
        }
        .build(&mut rng())
        .unwrap()
    }
    fn honest(&self) -> Transact {
        self.spend([Some(self.notes[0]), Some(self.notes[1])], [700, 250], 50)
    }
    /// One note and one dummy.
    fn with_dummy(&self) -> Transact {
        self.spend([Some(self.notes[0]), None], [500, 100], 0)
    }
    fn sign(&self, t: &mut Transact) {
        t.sig = sig::sign(self.keys.sk, JubjubScalar::from(77u64), wallet::message(&t.public));
    }
}

fn holds(t: &Transact) -> bool {
    let cs = ConstraintSystem::<Fr>::new_ref();
    cs.set_optimization_goal(OptimizationGoal::Constraints);
    t.clone().generate_constraints(cs.clone()).unwrap();
    cs.finalize();
    cs.is_satisfied().unwrap()
}

#[test]
fn honest_witnesses_hold() {
    let w = world();
    assert!(holds(&w.honest()));
    assert!(holds(&w.with_dummy()));
    assert!(holds(&w.spend([None, None], [0, 0], 0)));
    let big = w.spend([Some(w.notes[0]), Some(w.notes[1])], [0, 0], 1000);
    assert!(holds(&big));
}

/// A note above zero claimed to be a dummy would be spent a second time under
/// the other tag (and need not be in the tree at all).
#[test]
fn a_note_above_zero_cannot_take_the_dummy_tag() {
    let w = world();
    let mut r = rng();
    let n = w.notes[0];
    for inverse in [Fr::ZERO, f(600).inverse().unwrap(), f(1), Fr::rand(&mut r)] {
        let mut t = w.honest();
        t.inputs[0].claim = Some((true, inverse));
        t.public[1] = wallet::dummy_nullifier(w.keys.nk, n.rho, n.position);
        w.sign(&mut t);
        assert!(!holds(&t), "a note of 600 passed as a dummy");
    }
}

#[test]
fn an_amount_of_zero_cannot_take_the_note_tag() {
    let w = world();
    for inverse in [Fr::ZERO, Fr::ONE] {
        let mut t = w.with_dummy();
        let rho = t.inputs[1].rho;
        t.inputs[1].claim = Some((false, inverse));
        t.public[2] = wallet::nullifier(w.keys.nk, rho, 0);
        // Its path would have to be in the tree too; give it the root's own.
        t.inputs[1].path = wallet::walk(&w.leaves, 0).1;
        w.sign(&mut t);
        assert!(!holds(&t), "a zero input passed as a real note");
    }
}

/// The same, for a zero note that really is in the tree: only the "amount above
/// zero means not a dummy, zero means dummy" rule is left to refuse it.
#[test]
fn a_zero_note_in_the_tree_is_still_a_dummy() {
    let mut w = world();
    w.leaves.push(wallet::leaf(1, 0, wallet::oc(w.keys.owner(), f(13))));
    w.notes = [0, 1].map(|i| Note { path: wallet::walk(&w.leaves, i as u64).1, ..w.notes[i] });
    let mut t = w.with_dummy();
    t.inputs[1].rho = f(13);
    t.inputs[1].position = f(2);
    t.inputs[1].path = wallet::walk(&w.leaves, 2).1;
    t.inputs[1].claim = Some((false, Fr::ZERO));
    t.public[2] = wallet::nullifier(w.keys.nk, f(13), 2);
    w.sign(&mut t);
    assert!(!holds(&t));
}

#[test]
fn a_real_input_with_a_wrong_inverse_does_not_hold() {
    let w = world();
    let mut t = w.honest();
    t.inputs[0].claim = Some((false, f(5)));
    assert!(!holds(&t));
}

#[test]
fn a_dummys_public_nullifier_must_be_the_dummy_form() {
    let w = world();
    let mut t = w.with_dummy();
    let rho = t.inputs[1].rho;
    assert_eq!(t.public[2], wallet::dummy_nullifier(w.keys.nk, rho, 0));
    t.public[2] = wallet::nullifier(w.keys.nk, rho, 0);
    w.sign(&mut t);
    assert!(!holds(&t), "a dummy recorded a note's nullifier");
}

#[test]
fn a_real_input_must_be_in_the_tree() {
    let w = world();
    let mut t = w.honest();
    // Claim a million for the 400 note, and pay it out to fresh notes.
    t.inputs[1].amount = f(1_000_000);
    t.outputs[0].amount = f(1_000_300);
    t.public[3] = wallet::leaf(1, 1_000_300, f(21));
    w.sign(&mut t);
    assert!(!holds(&t));
}

#[test]
fn a_nullifier_cannot_be_chosen() {
    let w = world();
    for i in [1, 2] {
        let mut t = w.honest();
        t.public[i] = f(12345);
        w.sign(&mut t);
        assert!(!holds(&t));
    }
}

#[test]
fn a_new_leaf_cannot_be_chosen() {
    let w = world();
    let mut t = w.honest();
    t.public[3] = wallet::leaf(1, 1_000_000, f(21));
    w.sign(&mut t);
    assert!(!holds(&t));
}

/// -5,000 and 5,950: the sum still balances in the field.
#[test]
fn an_output_cannot_wrap_below_zero() {
    let w = world();
    let mut t = w.honest();
    for (i, amount) in [-f(5_000), f(5_950)].into_iter().enumerate() {
        t.outputs[i].amount = amount;
        t.public[3 + i] = private_circuit::hash::h(&[f(1), f(1), amount, t.outputs[i].oc]);
    }
    w.sign(&mut t);
    assert!(!holds(&t), "5,950 came out of 950");
}

#[test]
fn the_payout_cannot_be_negative_or_above_64_bits() {
    let w = world();
    let mut t = w.honest();
    // Outputs 700 and 500 from 1,000: the payout would be -200.
    t.outputs[1].amount = f(500);
    t.public[4] = wallet::leaf(1, 500, f(22));
    t.public[5] = -f(200);
    w.sign(&mut t);
    assert!(!holds(&t));
}

/// Nothing on the chain can make such a note; the range check does not rely on
/// that. Here a leaf of -5 is in the tree, spent beside the 600 note.
#[test]
fn an_input_amount_is_below_2_to_64() {
    let mut w = world();
    let wild = -f(5);
    let oc = wallet::oc(w.keys.owner(), f(14));
    w.leaves.push(private_circuit::hash::h(&[f(1), f(1), wild, oc]));
    w.notes = [0, 1].map(|i| Note { path: wallet::walk(&w.leaves, i as u64).1, ..w.notes[i] });
    let mut t = w.spend([Some(w.notes[0]), None], [600, 0], 0);
    t.inputs[1].amount = wild;
    t.inputs[1].rho = f(14);
    t.inputs[1].position = f(2);
    t.inputs[1].path = wallet::walk(&w.leaves, 2).1;
    t.public[2] = wallet::nullifier(w.keys.nk, f(14), 2);
    t.outputs[0].amount = f(595);
    t.public[3] = wallet::leaf(1, 595, f(21));
    w.sign(&mut t);
    assert!(!holds(&t));
}

#[test]
fn money_in_equals_money_out() {
    let w = world();
    let mut t = w.honest();
    t.outputs[0].amount = f(701);
    t.public[3] = wallet::leaf(1, 701, f(21));
    w.sign(&mut t);
    assert!(!holds(&t));
}

#[test]
fn the_public_asset_is_the_notes_asset() {
    let w = world();
    let mut t = w.honest();
    t.public[6] = f(2);
    w.sign(&mut t);
    assert!(!holds(&t));
}

#[test]
fn notes_of_one_asset_do_not_come_out_as_another() {
    let w = world();
    let mut t = w.honest();
    t.asset = f(2);
    t.public[3] = wallet::leaf(2, 700, f(21));
    t.public[4] = wallet::leaf(2, 250, f(22));
    t.public[6] = f(2);
    w.sign(&mut t);
    assert!(!holds(&t));
}

/// Every public input is under the owner's signature.
#[test]
fn the_owner_signs_the_public_inputs() {
    let w = world();
    let mut t = w.honest();
    t.public[7] = f(100); // ext changed, not signed again
    assert!(!holds(&t), "ext");
    let mut t = w.honest();
    t.sig = sig::sign(keys(5).sk, JubjubScalar::from(3u64), wallet::message(&t.public));
    assert!(!holds(&t), "somebody else's signature");
    let mut t = w.honest();
    t.sig = Default::default();
    assert!(!holds(&t), "no signature");
}

/// Somebody else's key, exit key or nk makes another owner, whose note is not
/// in the tree.
#[test]
fn each_secret_is_part_of_the_owner() {
    let w = world();
    let other = keys(9);
    for part in 0..3 {
        let mut t = w.honest();
        match part {
            0 => {
                t.pk = other.pk();
                t.sig = sig::sign(other.sk, JubjubScalar::from(3u64), wallet::message(&t.public));
            }
            1 => t.exit_hash = other.exit_hash,
            _ => {
                t.nk = other.nk;
                for i in 0..2 {
                    t.public[1 + i] = wallet::nullifier(other.nk, w.notes[i].rho, i as u64);
                }
                w.sign(&mut t);
            }
        }
        assert!(!holds(&t), "part {part}");
    }
}

/// The position in the nullifier is the position of the path.
#[test]
fn a_position_cannot_be_moved_to_make_a_new_nullifier() {
    let w = world();
    for extra in [1u64 << DEPTH, 2] {
        let mut t = w.honest();
        t.inputs[0].position = f(extra);
        t.public[1] = wallet::nullifier(w.keys.nk, w.notes[0].rho, extra);
        w.sign(&mut t);
        assert!(!holds(&t));
    }
}
