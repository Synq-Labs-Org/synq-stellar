//! `transact`: two notes in, two out, an optional public payout.
//! Public inputs, in order: root, nf1, nf2, cm1, cm2, pub_out, pub_asset, ext.
//!
//! Every private value is a field element here, not a narrower type, so that a
//! test can try any value a dishonest prover could. The constraints, not the
//! Rust types, are what limit them.
use crate::{hash, sig, tag, Fr, Res, DEPTH, V};
use ark_ff::{AdditiveGroup, BigInteger, Field, PrimeField};
use ark_r1cs_std::{
    alloc::AllocVar, boolean::Boolean, eq::EqGadget, fields::fp::FpVar, fields::FieldVar,
};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystemRef};

pub const PUBLIC: usize = 8;

#[derive(Clone)]
pub struct Input {
    pub amount: Fr,
    pub rho: Fr,
    pub position: Fr,
    pub path: [Fr; DEPTH],
    /// The "this is a dummy" bit and the inverse of the amount. `None` is what
    /// an honest wallet computes; a test sets something else to try to cheat.
    pub claim: Option<(bool, Fr)>,
}

impl Input {
    pub fn zero() -> Self {
        Input { amount: Fr::ZERO, rho: Fr::ZERO, position: Fr::ZERO, path: [Fr::ZERO; DEPTH], claim: None }
    }
}

#[derive(Clone, Copy)]
pub struct Output {
    pub amount: Fr,
    pub oc: Fr,
}

#[derive(Clone)]
pub struct Transact {
    pub public: [Fr; PUBLIC],
    pub asset: Fr,
    pub nk: Fr,
    pub exit_hash: Fr,
    pub pk: sig::Point,
    pub sig: sig::Sig,
    pub inputs: [Input; 2],
    pub outputs: [Output; 2],
}

/// Only the shape, for key setup.
impl Default for Transact {
    fn default() -> Self {
        Transact {
            public: [Fr::ZERO; PUBLIC],
            asset: Fr::ZERO,
            nk: Fr::ZERO,
            exit_hash: Fr::ZERO,
            pk: sig::public(crate::JubjubScalar::from(1u64)),
            sig: Default::default(),
            inputs: [Input::zero(), Input::zero()],
            outputs: [Output { amount: Fr::ZERO, oc: Fr::ZERO }; 2],
        }
    }
}

fn konst(v: u64) -> V {
    V::constant(Fr::from(v))
}
fn witness(cs: &ConstraintSystemRef<Fr>, v: Fr) -> Res<V> {
    V::new_witness(cs.clone(), || Ok(v))
}

/// `n` fresh bits of `v` and the number they add up to (so it is below 2^n).
fn bits(cs: &ConstraintSystemRef<Fr>, v: Fr, n: usize) -> Res<(V, Vec<Boolean<Fr>>)> {
    let big = v.into_bigint();
    let mut out = Vec::with_capacity(n);
    let mut sum = V::zero();
    let mut pow = Fr::ONE;
    for i in 0..n {
        let b = Boolean::new_witness(cs.clone(), || Ok(big.get_bit(i)))?;
        sum += FpVar::from(b.clone()) * pow;
        pow += pow;
        out.push(b);
    }
    Ok((sum, out))
}

/// A witness for `v` that is also proven to be below 2^n.
fn ranged(cs: &ConstraintSystemRef<Fr>, v: Fr, n: usize, checked: bool) -> Res<V> {
    let w = witness(cs, v)?;
    if checked {
        bits(cs, v, n)?.0.enforce_equal(&w)?;
    }
    Ok(w)
}

impl ConstraintSynthesizer<Fr> for Transact {
    fn generate_constraints(self, cs: ConstraintSystemRef<Fr>) -> Res<()> {
        let p: Vec<V> =
            self.public.iter().map(|v| V::new_input(cs.clone(), || Ok(*v))).collect::<Res<_>>()?;
        let (root, nfs, cms) = (&p[0], &p[1..3], &p[3..5]);
        let (pub_out, pub_asset, ext) = (&p[5], &p[6], &p[7]);

        let asset = witness(&cs, self.asset)?;
        let nk = witness(&cs, self.nk)?;
        let exit_hash = witness(&cs, self.exit_hash)?;

        // The spending key, and the owner id that commits to all three keys.
        let pk = sig::point_var(&cs, self.pk)?;
        let nk_hash = hash::var(&cs, &[konst(tag::NKH), nk.clone()])?;
        let pk_hash = hash::var(&cs, &[konst(tag::PKH), pk.x.clone(), pk.y.clone()])?;
        let owner = hash::var(&cs, &[konst(tag::OWNER), exit_hash, nk_hash, pk_hash])?;

        // Spent notes.
        let mut in_sum = V::zero();
        for (i, note) in self.inputs.iter().enumerate() {
            let amount = ranged(&cs, note.amount, 64, !cfg!(feature = "weak-range-input"))?;

            // Is this input a dummy? Forced both ways by the amount:
            // dummy * amount = 0, and amount * inverse = 1 - dummy.
            let (is_dummy, inverse) = note
                .claim
                .unwrap_or_else(|| (note.amount == Fr::ZERO, note.amount.inverse().unwrap_or(Fr::ZERO)));
            let dummy = Boolean::new_witness(cs.clone(), || Ok(is_dummy))?;
            let d = FpVar::from(dummy);
            let inverse = witness(&cs, inverse)?;
            let real = konst(1) - &d;
            if !cfg!(feature = "weak-dummy-zero") {
                d.mul_equals(&amount, &V::zero())?;
            }
            if !cfg!(feature = "weak-dummy-inverse") {
                amount.mul_equals(&inverse, &real)?;
            }

            // The position is made of the path's own 20 bits.
            let (position, path_bits) = bits(&cs, note.position, DEPTH)?;
            position.enforce_equal(&witness(&cs, note.position)?)?;
            let rho = witness(&cs, note.rho)?;
            let oc = hash::var(&cs, &[konst(tag::OC), owner.clone(), rho.clone()])?;
            let mut node = hash::var(&cs, &[konst(tag::NOTE), asset.clone(), amount.clone(), oc])?;
            for (bit, sibling) in path_bits.iter().zip(note.path) {
                let sibling = witness(&cs, sibling)?;
                let left = bit.select(&sibling, &node)?;
                let right = &node + &sibling - &left;
                node = hash::var(&cs, &[left, right])?;
            }
            // A real input is in the tree; a dummy need not be.
            if !cfg!(feature = "weak-membership") {
                (&node - root).mul_equals(&real, &V::zero())?;
            }

            // A dummy's nullifier has its own tag, so it can never be the
            // nullifier of a note that holds money.
            let nf_tag = if cfg!(feature = "weak-dummy-tag") {
                konst(tag::NF)
            } else {
                konst(tag::NF) + &d * Fr::from(tag::NF_DUMMY - tag::NF)
            };
            let nf = hash::var(&cs, &[nf_tag, nk.clone(), rho, position])?;
            if !cfg!(feature = "weak-nullifier") {
                nf.enforce_equal(&nfs[i])?;
            }
            in_sum += amount;
        }

        // New notes.
        let mut out_sum = V::zero();
        for (i, out) in self.outputs.iter().enumerate() {
            let amount = ranged(&cs, out.amount, 64, !cfg!(feature = "weak-range-output"))?;
            let oc = witness(&cs, out.oc)?;
            let cm = hash::var(&cs, &[konst(tag::NOTE), asset.clone(), amount.clone(), oc])?;
            if !cfg!(feature = "weak-commitment") {
                cm.enforce_equal(&cms[i])?;
            }
            out_sum += amount;
        }

        // Money in equals money out. Every term is below 2^64, so no sum wraps.
        if !cfg!(feature = "weak-range-payout") {
            bits(&cs, self.public[5], 64)?.0.enforce_equal(pub_out)?;
        }
        if !cfg!(feature = "weak-balance") {
            in_sum.enforce_equal(&(out_sum + pub_out))?;
        }
        // When money leaves, the named asset is the notes' asset.
        if !cfg!(feature = "weak-asset") {
            (&asset - pub_asset).mul_equals(pub_out, &V::zero())?;
        }

        // The owner signs all eight public inputs.
        let a = hash::var(&cs, &p[0..4])?;
        let b = hash::var(&cs, &p[4..7])?;
        let msg = hash::var(&cs, &[konst(tag::SIG), a, b, ext.clone()])?;
        let required = Boolean::constant(!cfg!(feature = "weak-signature"));
        sig::verify(&cs, &pk, (&pk.x, &pk.y), &msg, &self.sig, &required)
    }
}
