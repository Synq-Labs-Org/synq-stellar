//! What a wallet computes off chain: keys, note hashes, the tree, and the
//! witness of one spend.
use crate::{
    hash, sig, tag,
    transact::{Input, Output, Transact},
    Fr, JubjubScalar, DEPTH,
};
use ark_ff::{AdditiveGroup, BigInteger, PrimeField, UniformRand};
use ark_std::rand::{CryptoRng, RngCore};
use sha2::{Digest, Sha256};

fn f(v: u64) -> Fr {
    Fr::from(v)
}

pub fn nk_hash(nk: Fr) -> Fr {
    hash::h(&[f(tag::NKH), nk])
}
pub fn pk_hash(pk: &sig::Point) -> Fr {
    hash::h(&[f(tag::PKH), pk.x, pk.y])
}
/// SHA-256 of the open-exit public key with its first byte cleared.
pub fn exit_hash(exit_pk: &[u8; 32]) -> Fr {
    let mut a: [u8; 32] = Sha256::digest(exit_pk).into();
    a[0] = 0;
    Fr::from_be_bytes_mod_order(&a)
}
pub fn owner(exit_hash: Fr, nk_hash: Fr, pk_hash: Fr) -> Fr {
    hash::h(&[f(tag::OWNER), exit_hash, nk_hash, pk_hash])
}
pub fn oc(owner: Fr, rho: Fr) -> Fr {
    hash::h(&[f(tag::OC), owner, rho])
}
pub fn leaf(asset: u64, amount: u64, oc: Fr) -> Fr {
    hash::h(&[f(tag::NOTE), f(asset), f(amount), oc])
}
/// The nullifier of a note that holds money (amount above 0).
pub fn nullifier(nk: Fr, rho: Fr, position: u64) -> Fr {
    hash::h(&[f(tag::NF), nk, rho, f(position)])
}
pub fn dummy_nullifier(nk: Fr, rho: Fr, position: u64) -> Fr {
    hash::h(&[f(tag::NF_DUMMY), nk, rho, f(position)])
}
/// The one message the owner signs: all eight public inputs.
pub fn message(p: &[Fr; 8]) -> Fr {
    let a = hash::h(&p[0..4]);
    let b = hash::h(&p[4..7]);
    hash::h(&[f(tag::SIG), a, b, p[7]])
}

/// The secrets a spend needs.
#[derive(Clone, Copy)]
pub struct Keys {
    pub nk: Fr,
    pub sk: JubjubScalar,
    pub exit_hash: Fr,
}

impl Keys {
    /// From the 64-byte derivations (little-endian, reduced) and the raw
    /// open-exit public key.
    pub fn derive(nk64: &[u8; 64], spend64: &[u8; 64], exit_pk: &[u8; 32]) -> Keys {
        Keys {
            nk: Fr::from_le_bytes_mod_order(nk64),
            sk: JubjubScalar::from_le_bytes_mod_order(spend64),
            exit_hash: exit_hash(exit_pk),
        }
    }
    pub fn pk(&self) -> sig::Point {
        sig::public(self.sk)
    }
    pub fn owner(&self) -> Fr {
        owner(self.exit_hash, nk_hash(self.nk), pk_hash(&self.pk()))
    }
}

/// Root of the depth-20 tree holding `leaves`, and the path of `position`.
/// Empty leaves are 0.
pub fn walk(leaves: &[Fr], position: u64) -> (Fr, [Fr; DEPTH]) {
    let mut level = leaves.to_vec();
    let mut zero = Fr::ZERO;
    let mut i = position as usize;
    let mut path = [Fr::ZERO; DEPTH];
    for sibling in path.iter_mut() {
        if level.len() % 2 == 1 {
            level.push(zero);
        }
        *sibling = *level.get(i ^ 1).unwrap_or(&zero);
        level = level.chunks(2).map(hash::h).collect();
        zero = hash::h(&[zero, zero]);
        i >>= 1;
    }
    (level.first().copied().unwrap_or(zero), path)
}
pub fn root(leaves: &[Fr]) -> Fr {
    walk(leaves, 0).0
}

/// The root that `leaf` at `position` and `path` lead to.
pub fn climb(leaf: Fr, position: u64, path: &[Fr; DEPTH]) -> Fr {
    path.iter().enumerate().fold(leaf, |node, (i, sibling)| {
        if (position >> i) & 1 == 0 {
            hash::h(&[node, *sibling])
        } else {
            hash::h(&[*sibling, node])
        }
    })
}

#[derive(Clone, Copy)]
pub struct Note {
    pub amount: u64,
    pub rho: Fr,
    pub position: u64,
    pub path: [Fr; DEPTH],
}

pub struct Spend {
    pub keys: Keys,
    pub asset: u64,
    /// `None` (or a note of amount 0) is a dummy.
    pub inputs: [Option<Note>; 2],
    /// Amount and owner commitment of each new note.
    pub outputs: [(u64, Fr); 2],
    pub pub_out: u64,
    pub pub_asset: u64,
    pub root: Fr,
    pub ext: Fr,
}

impl Spend {
    /// The witness. `rng` gives the signature nonce and the dummies' randomness
    /// and must be the system's (tests may pass their own).
    pub fn build<R: RngCore + CryptoRng>(&self, rng: &mut R) -> Result<Transact, &'static str> {
        if self.keys.sk == JubjubScalar::ZERO {
            return Err("the spending key is zero");
        }
        let mut inputs = [Input::zero(), Input::zero()];
        let mut nfs = [Fr::ZERO; 2];
        let mut in_sum = 0u128;
        for i in 0..2 {
            match self.inputs[i].filter(|n| n.amount > 0) {
                Some(n) => {
                    if n.position >> DEPTH != 0 {
                        return Err("position outside the tree");
                    }
                    let commitment = oc(self.keys.owner(), n.rho);
                    let found = climb(leaf(self.asset, n.amount, commitment), n.position, &n.path);
                    if found != self.root {
                        return Err("an input note does not match the root: check asset, amount, rho, position and path");
                    }
                    nfs[i] = nullifier(self.keys.nk, n.rho, n.position);
                    in_sum += n.amount as u128;
                    inputs[i] = Input {
                        amount: f(n.amount),
                        rho: n.rho,
                        position: f(n.position),
                        path: n.path,
                        claim: None,
                    };
                }
                None => {
                    // A fresh random rho, so no two dummies share a nullifier.
                    inputs[i].rho = Fr::rand(rng);
                    nfs[i] = dummy_nullifier(self.keys.nk, inputs[i].rho, 0);
                }
            }
        }
        let out_sum = self.outputs[0].0 as u128 + self.outputs[1].0 as u128 + self.pub_out as u128;
        if in_sum != out_sum {
            return Err("inputs do not equal outputs plus the public payout");
        }
        if self.pub_out > 0 && self.pub_asset != self.asset {
            return Err("the public asset is not the notes' asset");
        }
        let public = [
            self.root,
            nfs[0],
            nfs[1],
            leaf(self.asset, self.outputs[0].0, self.outputs[0].1),
            leaf(self.asset, self.outputs[1].0, self.outputs[1].1),
            f(self.pub_out),
            f(self.pub_asset),
            self.ext,
        ];
        let nonce = JubjubScalar::rand(rng);
        Ok(Transact {
            public,
            asset: f(self.asset),
            nk: self.keys.nk,
            exit_hash: self.keys.exit_hash,
            pk: self.keys.pk(),
            sig: sig::sign(self.keys.sk, nonce, message(&public)),
            inputs,
            outputs: self.outputs.map(|(amount, oc)| Output { amount: f(amount), oc }),
        })
    }
}

/// A field element as 32 big-endian bytes.
pub fn be32(v: Fr) -> [u8; 32] {
    let mut out = [0u8; 32];
    out.copy_from_slice(&v.into_bigint().to_bytes_be());
    out
}
