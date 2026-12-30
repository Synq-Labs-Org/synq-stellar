//! The private pool's `transact` circuit, its hashes and what a wallet computes
//! off chain. Not audited.
pub mod hash;
pub mod sig;
pub mod transact;
pub mod wallet;
pub mod wire;

pub use ark_bls12_381::{Bls12_381, Fr};
pub use ark_ed_on_bls12_381::Fr as JubjubScalar;

use ark_r1cs_std::fields::fp::FpVar;
use ark_relations::r1cs::SynthesisError;

/// Depth of the note tree.
pub const DEPTH: usize = 20;

/// True when any rule was removed for a test. Nothing shipped may be built so.
pub const WEAKENED: bool = cfg!(feature = "weakened");

/// First argument of every tagged hash.
pub mod tag {
    pub const NOTE: u64 = 1;
    pub const NF: u64 = 2;
    pub const OWNER: u64 = 3;
    pub const SIG: u64 = 5;
    pub const OC: u64 = 6;
    pub const NKH: u64 = 7;
    pub const PKH: u64 = 8;
    /// Nullifier of an input of amount 0.
    pub const NF_DUMMY: u64 = 9;
}

pub type Res<T> = Result<T, SynthesisError>;
pub type V = FpVar<Fr>;
