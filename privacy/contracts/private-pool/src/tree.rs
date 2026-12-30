//! The note tree, kept as its right edge, and the last 128 roots.
//!
//! The roots live in one entry, so the only keys a call cannot name in advance
//! are the positions of the notes it adds.
use crate::{fail, Error, Key};
use soroban_poseidon::PoseidonSponge;
use soroban_sdk::{contracttype, crypto::bls12_381::Bls12381Fr as Fr, BytesN, Env, Vec, U256};

pub const DEPTH: u32 = 20;
pub const ROOTS: u32 = 128;

/// One sponge per width, built only when first used.
pub struct Hashes {
    e: Env,
    w3: Option<PoseidonSponge<3, Fr>>,
    w4: Option<PoseidonSponge<4, Fr>>,
    w5: Option<PoseidonSponge<5, Fr>>,
}

impl Hashes {
    pub fn new(e: &Env) -> Self {
        Hashes { e: e.clone(), w3: None, w4: None, w5: None }
    }
    pub fn h2(&mut self, a: U256, b: U256) -> U256 {
        let v = Vec::from_array(&self.e, [a, b]);
        self.w3.get_or_insert_with(|| PoseidonSponge::<3, Fr>::new(&self.e)).compute_hash(&v)
    }
    pub fn h3(&mut self, a: U256, b: U256, c: U256) -> U256 {
        let v = Vec::from_array(&self.e, [a, b, c]);
        self.w4.get_or_insert_with(|| PoseidonSponge::<4, Fr>::new(&self.e)).compute_hash(&v)
    }
    pub fn h4(&mut self, a: U256, b: U256, c: U256, d: U256) -> U256 {
        let v = Vec::from_array(&self.e, [a, b, c, d]);
        self.w5.get_or_insert_with(|| PoseidonSponge::<5, Fr>::new(&self.e)).compute_hash(&v)
    }
}

#[contracttype]
#[derive(Clone)]
pub struct Tree {
    pub count: u32,
    /// How many roots have been recorded after the empty one.
    pub writes: u32,
    /// The last left-hand node at each level.
    pub edge: Vec<U256>,
}

fn bytes(e: &Env, x: &U256) -> BytesN<32> {
    let mut a = [0u8; 32];
    x.to_be_bytes().copy_into_slice(&mut a);
    BytesN::from_array(e, &a)
}

/// Stores the empty tree. Returns nothing a caller needs.
pub fn create(e: &Env) {
    let mut h = Hashes::new(e);
    let mut zero = U256::from_u32(e, 0);
    let mut zeros = Vec::new(e);
    for _ in 0..DEPTH {
        zeros.push_back(zero.clone());
        zero = h.h2(zero.clone(), zero);
    }
    e.storage().instance().set(&Key::Zeros, &zeros);
    let s = e.storage().persistent();
    s.set(&Key::Tree, &Tree { count: 0, writes: 0, edge: zeros });
    s.set(&Key::Roots, &Vec::from_array(e, [bytes(e, &zero)]));
}

pub fn load(e: &Env) -> Tree {
    e.storage().persistent().get(&Key::Tree).unwrap()
}

pub fn roots(e: &Env) -> Vec<BytesN<32>> {
    e.storage().persistent().get(&Key::Roots).unwrap()
}

pub fn root(e: &Env) -> BytesN<32> {
    let t = load(e);
    let ring = roots(e);
    #[cfg(feature = "weak-root-eviction")]
    return ring.get_unchecked(t.writes);
    #[cfg(not(feature = "weak-root-eviction"))]
    ring.get_unchecked(t.writes % ROOTS)
}

pub fn known(e: &Env, root: &BytesN<32>) -> bool {
    roots(e).contains(root)
}

/// Adds one to four leaves with shared hashing. Returns the first position.
pub fn append(e: &Env, h: &mut Hashes, leaves: &[U256]) -> u32 {
    let zeros: Vec<U256> = e.storage().instance().get(&Key::Zeros).unwrap();
    let mut t = load(e);
    let start = t.count;
    if leaves.len() > 4 || start + leaves.len() as u32 > 1 << DEPTH {
        fail(e, Error::TreeFull);
    }
    let mut nodes: [U256; 4] = core::array::from_fn(|i| leaves[i.min(leaves.len() - 1)].clone());
    let mut n = leaves.len();
    let mut first = start;
    for level in 0..DEPTH {
        let mut out = 0;
        let mut i = 0;
        if first & 1 == 1 {
            nodes[0] = h.h2(t.edge.get_unchecked(level), nodes[0].clone());
            out = 1;
            i = 1;
        }
        while i < n {
            t.edge.set(level, nodes[i].clone());
            let right = if i + 1 < n { nodes[i + 1].clone() } else { zeros.get_unchecked(level) };
            nodes[out] = h.h2(nodes[i].clone(), right);
            out += 1;
            i += 2;
        }
        n = out;
        first >>= 1;
    }
    t.count = start + leaves.len() as u32;
    t.writes += 1;

    let mut ring = roots(e);
    let root = bytes(e, &nodes[0]);
    #[cfg(feature = "weak-root-eviction")]
    let grow = true;
    #[cfg(not(feature = "weak-root-eviction"))]
    let grow = ring.len() < ROOTS;
    if grow {
        ring.push_back(root);
    } else {
        ring.set(t.writes % ROOTS, root);
    }

    let s = e.storage().persistent();
    s.set(&Key::Tree, &t);
    s.set(&Key::Roots, &ring);
    crate::keep(e, &Key::Tree);
    crate::keep(e, &Key::Roots);
    start
}
