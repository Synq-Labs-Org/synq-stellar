//! Makes the proving and verifying key from fresh system randomness.
//!
//! Whoever knows that randomness could forge proofs. It exists only inside this
//! process: it is never printed, saved or derived from anything, and is gone
//! when the program ends. This is a one-party setup, fit for a test network
//! with test money, and not for anything of value.
//!
//! Usage: private-setup <output folder>
use ark_groth16::Groth16;
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystem, OptimizationGoal};
use ark_serialize::CanonicalSerialize;
use ark_std::rand::{rngs::StdRng, SeedableRng};
use private_circuit::{transact::Transact, wire::PoolKey, Bls12_381, WEAKENED};

const _: () = assert!(!WEAKENED, "a key is never made for a weakened circuit");

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn main() {
    let out = std::path::PathBuf::from(std::env::args().nth(1).expect("output folder"));
    std::fs::create_dir_all(&out).unwrap();

    let cs = ConstraintSystem::new_ref();
    cs.set_optimization_goal(OptimizationGoal::Constraints);
    Transact::default().generate_constraints(cs.clone()).unwrap();
    cs.finalize();
    println!("constraints {}", cs.num_constraints());

    let mut seed = [0u8; 32];
    getrandom::getrandom(&mut seed).expect("system randomness");
    let mut rng = StdRng::from_seed(seed);
    let pk = Groth16::<Bls12_381>::generate_random_parameters_with_reduction(Transact::default(), &mut rng)
        .expect("setup");

    let mut bytes = Vec::new();
    pk.serialize_uncompressed(&mut bytes).unwrap();
    std::fs::write(out.join("transact.pk"), &bytes).unwrap();

    let key = PoolKey::new(&pk.vk);
    let ic: Vec<String> = key.ic.iter().map(|p| format!("\"{}\"", hex(p))).collect();
    let json = format!(
        "{{\n  \"alpha_neg\": \"{}\",\n  \"beta\": \"{}\",\n  \"gamma_neg\": \"{}\",\n  \"delta_neg\": \"{}\",\n  \"ic\": [\n    {}\n  ]\n}}\n",
        hex(&key.alpha_neg),
        hex(&key.beta),
        hex(&key.gamma_neg),
        hex(&key.delta_neg),
        ic.join(",\n    ")
    );
    std::fs::write(out.join("transact.vk.json"), json).unwrap();
    println!("proving key {} bytes, written to {}", bytes.len(), out.display());
}
