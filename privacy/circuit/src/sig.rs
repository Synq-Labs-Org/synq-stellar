//! Schnorr signature on Jubjub (the curve inside BLS12-381) with a Poseidon
//! challenge. arkworks has no signature gadget, so this joins two of its
//! gadgets: curve arithmetic and the Poseidon sponge. Not audited.
use crate::{hash, Fr, JubjubScalar as JFr, Res, V};
use ark_ec::{AffineRepr, CurveGroup, PrimeGroup};
use ark_ed_on_bls12_381::{constraints::EdwardsVar, EdwardsAffine, EdwardsProjective};
use ark_ff::{BigInteger, PrimeField};
use ark_r1cs_std::{
    alloc::AllocVar, boolean::Boolean, convert::ToBitsGadget, eq::EqGadget, groups::CurveVar,
};
use ark_relations::r1cs::ConstraintSystemRef;

pub type Point = EdwardsAffine;

#[derive(Clone, Copy)]
pub struct Sig {
    pub r: Point,
    pub s: JFr,
}

impl Default for Sig {
    fn default() -> Self {
        Sig { r: Point::zero(), s: JFr::from(0u64) }
    }
}

pub fn public(sk: JFr) -> Point {
    (Point::generator() * sk).into_affine()
}

fn challenge(r: &Point, pk: &Point, msg: Fr) -> Fr {
    hash::h(&[hash::h(&[r.x, r.y]), pk.x, pk.y, msg])
}

/// `nonce` must be fresh, secret and unpredictable for every signature: two
/// signatures with one nonce give away the spending key.
pub fn sign(sk: JFr, nonce: JFr, msg: Fr) -> Sig {
    let r = public(nonce);
    let e = challenge(&r, &public(sk), msg);
    let e = JFr::from_le_bytes_mod_order(&e.into_bigint().to_bytes_le());
    Sig { r, s: nonce + e * sk }
}

/// A point witness: on the curve and in the prime-order group.
pub fn point_var(cs: &ConstraintSystemRef<Fr>, p: Point) -> Res<EdwardsVar> {
    EdwardsVar::new_witness(cs.clone(), || Ok(p))
}

/// Check s*G == R + e*PK when `required` is true.
pub fn verify(
    cs: &ConstraintSystemRef<Fr>,
    pk: &EdwardsVar,
    pk_xy: (&V, &V),
    msg: &V,
    sig: &Sig,
    required: &Boolean<Fr>,
) -> Res<()> {
    let r = point_var(cs, sig.r)?;
    let rh = hash::var(cs, &[r.x.clone(), r.y.clone()])?;
    let e = hash::var(cs, &[rh, pk_xy.0.clone(), pk_xy.1.clone(), msg.clone()])?;

    let s_bits = sig.s.into_bigint();
    let bits: Vec<_> = (0..JFr::MODULUS_BIT_SIZE as usize)
        .map(|i| Boolean::new_witness(cs.clone(), || Ok(s_bits.get_bit(i))))
        .collect::<Res<_>>()?;
    let mut powers = Vec::with_capacity(bits.len());
    let mut g = EdwardsProjective::generator();
    for _ in 0..bits.len() {
        powers.push(g);
        g += g;
    }
    let mut sg = EdwardsVar::zero();
    sg.precomputed_base_scalar_mul_le(bits.iter().zip(powers.iter()))?;
    let epk = pk.scalar_mul_le(e.to_bits_le()?.iter())?;
    sg.conditional_enforce_equal(&(r + epk), required)
}
