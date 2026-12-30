//! The byte layout Stellar's BLS12-381 host functions use, and the verifying
//! key in the form the pool stores.
use crate::{Bls12_381, Fr};
use ark_bls12_381::{Fq, Fq2, G1Affine, G2Affine};
use ark_ec::{AffineRepr, CurveGroup};
use ark_ff::{BigInteger, PrimeField};
use ark_groth16::{Proof, VerifyingKey};

pub const G1: usize = 96;
pub const G2: usize = 192;
pub const IC: usize = crate::transact::PUBLIC + 1;
/// alpha_neg, beta, gamma_neg, delta_neg, then the nine `ic` points.
pub const VK_BYTES: usize = G1 + 3 * G2 + IC * G1;

pub fn g1(p: &G1Affine) -> [u8; G1] {
    let mut o = [0u8; G1];
    match p.xy() {
        None => o[0] = 0x40,
        Some((x, y)) => {
            o[..48].copy_from_slice(&x.into_bigint().to_bytes_be());
            o[48..].copy_from_slice(&y.into_bigint().to_bytes_be());
        }
    }
    o
}

pub fn g2(p: &G2Affine) -> [u8; G2] {
    let mut o = [0u8; G2];
    match p.xy() {
        None => o[0] = 0x40,
        Some((x, y)) => {
            for (i, v) in [x.c1, x.c0, y.c1, y.c0].iter().enumerate() {
                o[i * 48..(i + 1) * 48].copy_from_slice(&v.into_bigint().to_bytes_be());
            }
        }
    }
    o
}

fn fq(b: &[u8]) -> Option<Fq> {
    let v = Fq::from_be_bytes_mod_order(b);
    (v.into_bigint().to_bytes_be() == b).then_some(v)
}

pub fn g1_read(b: &[u8]) -> Option<G1Affine> {
    if b.len() != G1 {
        return None;
    }
    if b[0] == 0x40 && b[1..].iter().all(|x| *x == 0) {
        return Some(G1Affine::identity());
    }
    let p = G1Affine::new_unchecked(fq(&b[..48])?, fq(&b[48..])?);
    (p.is_on_curve() && p.is_in_correct_subgroup_assuming_on_curve()).then_some(p)
}

pub fn g2_read(b: &[u8]) -> Option<G2Affine> {
    if b.len() != G2 {
        return None;
    }
    if b[0] == 0x40 && b[1..].iter().all(|x| *x == 0) {
        return Some(G2Affine::identity());
    }
    let part = |i: usize| fq(&b[i * 48..(i + 1) * 48]);
    let p = G2Affine::new_unchecked(Fq2::new(part(1)?, part(0)?), Fq2::new(part(3)?, part(2)?));
    (p.is_on_curve() && p.is_in_correct_subgroup_assuming_on_curve()).then_some(p)
}

/// The key as the pool stores it: alpha, gamma and delta already negated.
pub struct PoolKey {
    pub alpha_neg: [u8; G1],
    pub beta: [u8; G2],
    pub gamma_neg: [u8; G2],
    pub delta_neg: [u8; G2],
    pub ic: Vec<[u8; G1]>,
}

fn neg1(p: G1Affine) -> G1Affine {
    (-p.into_group()).into_affine()
}
fn neg2(p: G2Affine) -> G2Affine {
    (-p.into_group()).into_affine()
}

impl PoolKey {
    pub fn new(vk: &VerifyingKey<Bls12_381>) -> PoolKey {
        PoolKey {
            alpha_neg: g1(&neg1(vk.alpha_g1)),
            beta: g2(&vk.beta_g2),
            gamma_neg: g2(&neg2(vk.gamma_g2)),
            delta_neg: g2(&neg2(vk.delta_g2)),
            ic: vk.gamma_abc_g1.iter().map(g1).collect(),
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut o = Vec::with_capacity(VK_BYTES);
        o.extend_from_slice(&self.alpha_neg);
        o.extend_from_slice(&self.beta);
        o.extend_from_slice(&self.gamma_neg);
        o.extend_from_slice(&self.delta_neg);
        for p in &self.ic {
            o.extend_from_slice(p);
        }
        o
    }

    pub fn read(b: &[u8]) -> Option<VerifyingKey<Bls12_381>> {
        if b.len() != VK_BYTES {
            return None;
        }
        let g2_at = |i: usize| g2_read(&b[G1 + i * G2..G1 + (i + 1) * G2]);
        Some(VerifyingKey {
            alpha_g1: neg1(g1_read(&b[..G1])?),
            beta_g2: g2_at(0)?,
            gamma_g2: neg2(g2_at(1)?),
            delta_g2: neg2(g2_at(2)?),
            gamma_abc_g1: (0..IC)
                .map(|i| g1_read(&b[G1 + 3 * G2 + i * G1..G1 + 3 * G2 + (i + 1) * G1]))
                .collect::<Option<_>>()?,
        })
    }
}

pub fn proof_bytes(p: &Proof<Bls12_381>) -> ([u8; G1], [u8; G2], [u8; G1]) {
    (g1(&p.a), g2(&p.b), g1(&p.c))
}

pub fn proof_read(a: &[u8], b: &[u8], c: &[u8]) -> Option<Proof<Bls12_381>> {
    Some(Proof { a: g1_read(a)?, b: g2_read(b)?, c: g1_read(c)? })
}

/// A public input from its 32 big-endian bytes; `None` at or above the field size.
pub fn field(b: &[u8; 32]) -> Option<Fr> {
    let v = Fr::from_be_bytes_mod_order(b);
    (crate::wallet::be32(v) == *b).then_some(v)
}
