//! That the wallet and the pool hash alike, that the key shape fits any
//! witness, and that the pool build under test is the one meant.
use ark_ff::{PrimeField, UniformRand};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystem, OptimizationGoal};
use ark_std::rand::{rngs::StdRng, SeedableRng};
use private_circuit::{hash, transact::Transact, Fr};
use private_tests::*;
use soroban_poseidon::PoseidonSponge;
use soroban_sdk::{crypto::bls12_381::Bls12381Fr, Env, Vec, U256};

macro_rules! on_chain {
    ($width:literal, $e:expr, $v:expr) => {{
        let v = Vec::from_iter($e, $v.iter().map(|x| U256::from_be_bytes($e, be($e, *x).as_ref())));
        let out = PoseidonSponge::<$width, Bls12381Fr>::new($e).compute_hash(&v);
        let mut a = [0u8; 32];
        out.to_be_bytes().copy_into_slice(&mut a);
        Fr::from_be_bytes_mod_order(&a)
    }};
}

#[test]
fn the_circuit_and_the_host_hash_alike() {
    let e = Env::default();
    e.cost_estimate().disable_resource_limits();
    let mut r = StdRng::seed_from_u64(5);
    for _ in 0..20 {
        let v: std::vec::Vec<Fr> = (0..4).map(|_| Fr::rand(&mut r)).collect();
        assert_eq!(hash::h(&v[..2]), on_chain!(3, &e, &v[..2]));
        assert_eq!(hash::h(&v[..3]), on_chain!(4, &e, &v[..3]));
        assert_eq!(hash::h(&v), on_chain!(5, &e, &v));
    }
}

/// The key is made from an empty witness, so an honest one must have the very
/// same constraints.
#[test]
fn every_witness_has_the_shape_the_key_was_made_for() {
    let shape = |t: Transact| {
        let cs = ConstraintSystem::<Fr>::new_ref();
        cs.set_optimization_goal(OptimizationGoal::Constraints);
        t.generate_constraints(cs.clone()).unwrap();
        cs.finalize();
        cs.to_matrices().unwrap()
    };
    let o = one();
    let honest = o.witness(UNIT, &o.w.side(0, Some(o.w.somebody())));
    assert!(satisfied(&honest));
    let (a, b) = (shape(Transact::default()), shape(honest));
    assert_eq!((a.a, a.b, a.c), (b.a, b.b, b.c));
    println!("MEASURE constraints={} public_inputs={}", a.num_constraints, a.num_instance_variables - 1);
}

#[test]
fn the_shipped_build_has_no_weakening() {
    let code = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../target/pool-wasm/shipped/private_pool.wasm"))
        .expect("run scripts/build-pool.sh");
    assert!(!code.windows(8).any(|w| w == b"weakened"), "the shipped pool was built with a protection removed");
    assert!(!private_circuit::WEAKENED || cfg!(feature = "weak-dummy-tag"));
}
