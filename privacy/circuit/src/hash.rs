//! Poseidon over the BLS12-381 scalar field, widths 2..5, the same tables as
//! Stellar's soroban-poseidon. Output is state[0], as soroban-poseidon does.
use crate::{Fr, Res, V};
use ark_crypto_primitives::sponge::{
    constraints::CryptographicSpongeVar,
    poseidon::{constraints::PoseidonSpongeVar, PoseidonConfig, PoseidonSponge},
    CryptographicSponge,
};
use ark_ff::PrimeField;
use ark_relations::r1cs::ConstraintSystemRef;
use std::sync::OnceLock;

static TABLES: &[u8] = include_bytes!("../constants.bin");

pub fn config(t: usize) -> &'static PoseidonConfig<Fr> {
    static C: OnceLock<Vec<PoseidonConfig<Fr>>> = OnceLock::new();
    &C.get_or_init(|| {
        let mut it = TABLES.chunks_exact(32).map(Fr::from_be_bytes_mod_order);
        let out = (2..=5)
            .map(|t| {
                let ark = (0..64).map(|_| (&mut it).take(t).collect()).collect();
                let mds = (0..t).map(|_| (&mut it).take(t).collect()).collect();
                PoseidonConfig::new(8, 56, 5, mds, ark, t - 1, 1)
            })
            .collect();
        assert!(it.next().is_none());
        out
    })[t - 2]
}

/// One permutation over [0, inputs...]; all of the state.
pub fn permute(inputs: &[Fr]) -> Vec<Fr> {
    let mut s = PoseidonSponge::new(config(inputs.len() + 1));
    s.absorb(&inputs.to_vec());
    let _: Vec<Fr> = s.squeeze_field_elements(1);
    s.state
}
pub fn h(inputs: &[Fr]) -> Fr {
    permute(inputs)[0]
}

pub fn permute_var(cs: &ConstraintSystemRef<Fr>, inputs: &[V]) -> Res<Vec<V>> {
    let mut s = PoseidonSpongeVar::new(cs.clone(), config(inputs.len() + 1));
    s.absorb(&inputs.to_vec())?;
    let _ = s.squeeze_field_elements(1)?;
    Ok(s.state)
}
pub fn var(cs: &ConstraintSystemRef<Fr>, inputs: &[V]) -> Res<V> {
    Ok(permute_var(cs, inputs)?.swap_remove(0))
}
