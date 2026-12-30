//! The private pool: everybody's private money as sealed notes. Money comes in
//! in the open (`pay_in`), moves by zero-knowledge proof (`transact`, `swap`)
//! and can always leave in the open with the owner's signature (`open_exit`).
//!
//! The verifying key, tokens and caps are fixed when the pool is created. There
//! is no upgrade. The only switch pauses pay-ins. Not audited.
#![no_std]
mod tree;

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype,
    crypto::bls12_381::{Bls12381Fr, Bls12381G1Affine, Bls12381G2Affine},
    panic_with_error,
    token::TokenClient,
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, String, Vec, U256,
};
use tree::{Hashes, DEPTH};

#[cfg(feature = "weakened")]
soroban_sdk::contractmeta!(key = "weakened", val = "protections removed for a test");

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// A 32-byte value at or above the field size.
    NotBelowField = 1,
    NumberTooLarge = 2,
    InputCount = 3,
    UnknownRoot = 4,
    BadProof = 5,
    AlreadySpent = 6,
    Expired = 7,
    /// A swap half sent alone.
    ConditionNotAllowed = 8,
    ConditionMissing = 9,
    ConditionUnmet = 10,
    SwapPaysOut = 11,
    UnknownAsset = 12,
    FeeAboveAmount = 13,
    NoRelayer = 14,
    NoRecipient = 15,
    PayInsPaused = 16,
    OverPayInCap = 17,
    OverTotalCap = 18,
    ShortDelivery = 19,
    ZeroAmount = 20,
    TotalTooLow = 21,
    TreeFull = 22,
    SealedCount = 23,
    BadPath = 24,
    PayToSelf = 25,
    BadSetup = 26,
    NoSuchNote = 27,
}

fn fail(e: &Env, error: Error) -> ! {
    panic_with_error!(e, error)
}

/// The Groth16 verifying key, with alpha, gamma and delta already negated.
#[contracttype]
#[derive(Clone)]
pub struct VerifyingKey {
    pub alpha_neg: BytesN<96>,
    pub beta: BytesN<192>,
    pub gamma_neg: BytesN<192>,
    pub delta_neg: BytesN<192>,
    pub ic: Vec<BytesN<96>>,
}

#[contracttype]
#[derive(Clone)]
pub struct Proof {
    pub a: BytesN<96>,
    pub b: BytesN<192>,
    pub c: BytesN<96>,
}

/// Everything a relayer could try to change. It is hashed into `ext`, which the
/// owner signs and the proof is bound to.
#[contracttype]
#[derive(Clone)]
pub struct Side {
    pub recipient: Option<Address>,
    pub relayer: Option<Address>,
    pub fee: u64,
    pub deadline: u64,
    /// The sealed messages of the two new notes, in their order.
    pub sealed: Vec<BytesN<176>>,
    /// For a swap: a note that the other side must add in the same call.
    pub require_leaf: Option<BytesN<32>>,
}

#[contracttype]
#[derive(Clone)]
pub struct Spend {
    pub proof: Proof,
    /// root, nf1, nf2, cm1, cm2, pub_out, pub_asset.
    pub inputs: Vec<BytesN<32>>,
    pub side: Side,
}

#[contracttype]
#[derive(Clone)]
pub struct Note {
    pub leaf: BytesN<32>,
    pub sealed: BytesN<176>,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    /// Asset 1 is `tokens[0]`, asset 2 is `tokens[1]`, and so on.
    pub tokens: Vec<Address>,
    pub max_pay_in: Vec<i128>,
    pub max_total: Vec<i128>,
    pub pauser: Address,
}

#[contracttype]
#[derive(Clone)]
pub struct State {
    pub config: Config,
    pub pay_ins_paused: bool,
}

#[contracttype]
pub enum Key {
    Verifier,
    Config,
    Paused,
    Zeros,
    Tree,
    Roots,
    Total(u32),
    Note(u32),
    Spent(BytesN<32>),
}

const LEDGERS_A_DAY: u32 = 17_280;
/// Most notes one `keep_alive` may touch.
const KEEP_AT_MOST: u32 = 64;

/// Gives a persistent entry the longest life the network allows.
fn keep(e: &Env, key: &Key) {
    let max = e.storage().max_ttl();
    e.storage().persistent().extend_ttl(key, max.saturating_sub(LEDGERS_A_DAY), max);
}

/// The same for the contract, its settings and its code.
fn keep_instance(e: &Env) {
    let max = e.storage().max_ttl();
    e.storage().instance().extend_ttl(max.saturating_sub(7 * LEDGERS_A_DAY), max);
}

/// The BLS12-381 scalar field size.
const MODULUS: [u8; 32] = [
    0x73, 0xed, 0xa7, 0x53, 0x29, 0x9d, 0x7d, 0x48, 0x33, 0x39, 0xd8, 0x08, 0x09, 0xa1, 0xd8, 0x05,
    0x53, 0xbd, 0xa4, 0x02, 0xff, 0xfe, 0x5b, 0xfe, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01,
];

/// Refuses any 32 bytes that are not the one true spelling of a field element.
fn canonical(e: &Env, x: &BytesN<32>) {
    if !cfg!(feature = "weak-input-check") && x.to_array() >= MODULUS {
        fail(e, Error::NotBelowField);
    }
}

/// A number carried as a public input. All 32 bytes must be it.
fn number(e: &Env, x: &BytesN<32>) -> u64 {
    let b = x.to_array();
    if !cfg!(feature = "weak-full-read") && b[..24] != [0u8; 24] {
        fail(e, Error::NumberTooLarge);
    }
    let mut low = [0u8; 8];
    low.copy_from_slice(&b[24..]);
    u64::from_be_bytes(low)
}

fn int(e: &Env, x: &BytesN<32>) -> U256 {
    U256::from_be_bytes(e, x.as_ref())
}
fn word(e: &Env, x: &U256) -> BytesN<32> {
    let mut a = [0u8; 32];
    x.to_be_bytes().copy_into_slice(&mut a);
    BytesN::from_array(e, &a)
}
fn small(e: &Env, x: u32) -> U256 {
    U256::from_u32(e, x)
}
fn amount_word(e: &Env, x: u64) -> U256 {
    U256::from_u128(e, x as u128)
}

/// SHA-256 cut to 248 bits, so it is always a field element.
fn digest(e: &Env, data: &Bytes) -> BytesN<32> {
    let mut a = e.crypto().sha256(data).to_array();
    a[0] = 0;
    BytesN::from_array(e, &a)
}

// Hash tags, as in the circuit.
const NOTE: u32 = 1;
const NF: u32 = 2;
const OWNER: u32 = 3;
const OC: u32 = 6;
const NKH: u32 = 7;

#[contract]
pub struct Pool;

#[contractimpl]
impl Pool {
    pub fn __constructor(
        e: Env,
        vk: VerifyingKey,
        tokens: Vec<Address>,
        max_pay_in: Vec<i128>,
        max_total: Vec<i128>,
        pauser: Address,
    ) {
        let n = tokens.len();
        if vk.ic.len() != 9 || n == 0 || max_pay_in.len() != n || max_total.len() != n {
            fail(&e, Error::BadSetup);
        }
        for i in 0..n {
            if max_pay_in.get_unchecked(i) < 0 || max_total.get_unchecked(i) < 0 {
                fail(&e, Error::BadSetup);
            }
            if tokens.first_index_of(tokens.get_unchecked(i)) != Some(i) {
                fail(&e, Error::BadSetup);
            }
            e.storage().instance().set(&Key::Total(i + 1), &0i128);
        }
        let s = e.storage().instance();
        s.set(&Key::Verifier, &vk);
        s.set(&Key::Config, &Config { tokens, max_pay_in, max_total, pauser });
        s.set(&Key::Paused, &false);
        tree::create(&e);
        keep(&e, &Key::Tree);
        keep(&e, &Key::Roots);
        keep_instance(&e);
    }

    /// Money in, in the open. Returns the new note's position.
    pub fn pay_in(
        e: Env,
        from: Address,
        asset: u32,
        amount: u64,
        oc: BytesN<32>,
        sealed: BytesN<176>,
    ) -> u32 {
        if !cfg!(feature = "weak-from-auth") {
            from.require_auth();
        }
        let s = e.storage().instance();
        if !cfg!(feature = "weak-pause") && s.get(&Key::Paused).unwrap_or(true) {
            fail(&e, Error::PayInsPaused);
        }
        canonical(&e, &oc);
        if !cfg!(feature = "weak-zero-pay-in") && amount == 0 {
            fail(&e, Error::ZeroAmount);
        }
        let config = config(&e);
        let token = token(&e, &config, asset);
        let value = amount as i128;
        if !cfg!(feature = "weak-pay-in-cap") && value > config.max_pay_in.get_unchecked(asset - 1) {
            fail(&e, Error::OverPayInCap);
        }
        let after = total(&e, asset) + value;
        if !cfg!(feature = "weak-total-cap") && after > config.max_total.get_unchecked(asset - 1) {
            fail(&e, Error::OverTotalCap);
        }
        // Count only what really arrived.
        let me = e.current_contract_address();
        let before = token.balance(&me);
        token.transfer(&from, &me, &value);
        if !cfg!(feature = "weak-delivery") && token.balance(&me) - before != value {
            fail(&e, Error::ShortDelivery);
        }
        s.set(&Key::Total(asset), &after);

        let mut h = Hashes::new(&e);
        let leaf = h.h4(small(&e, NOTE), small(&e, asset), amount_word(&e, amount), int(&e, &oc));
        let position = tree::append(&e, &mut h, core::slice::from_ref(&leaf));
        store(&e, position, word(&e, &leaf), sealed);
        keep_instance(&e);
        position
    }

    /// A private payment. Returns the first new position.
    pub fn transact(e: Env, spend: Spend) -> u32 {
        if !cfg!(feature = "weak-condition") && spend.side.require_leaf.is_some() {
            fail(&e, Error::ConditionNotAllowed);
        }
        let made = apply(&e, &spend);
        add(&e, &[(made.0, &spend.side)])
    }

    /// Two spends that happen together or not at all. Each demands a note that
    /// the other makes, and neither pays anything out in the open.
    pub fn swap(e: Env, first: Spend, second: Spend) -> u32 {
        for s in [&first, &second] {
            match &s.side.require_leaf {
                Some(leaf) => canonical(&e, leaf),
                None => fail(&e, Error::ConditionMissing),
            }
            if !cfg!(feature = "weak-swap-payout") {
                if let Some(out) = s.inputs.get(5) {
                    if out.to_array() != [0u8; 32] {
                        fail(&e, Error::SwapPaysOut);
                    }
                }
            }
        }
        let a = apply(&e, &first).0;
        let b = apply(&e, &second).0;
        if !cfg!(feature = "weak-demand") {
            for (need, made) in [(&first.side.require_leaf, &b), (&second.side.require_leaf, &a)] {
                let need = need.clone().unwrap();
                if made[0] != need && made[1] != need {
                    fail(&e, Error::ConditionUnmet);
                }
            }
        }
        add(&e, &[(a, &first.side), (b, &second.side)])
    }

    /// The way out that needs no proof, no server and no account: the note's
    /// opening, the nullifier secret and the owner's ed25519 signature over who
    /// is paid. Anybody may send it; only `to` is paid.
    #[allow(clippy::too_many_arguments)]
    pub fn open_exit(
        e: Env,
        asset: u32,
        amount: u64,
        rho: BytesN<32>,
        position: u32,
        path: Vec<BytesN<32>>,
        nk: BytesN<32>,
        pk_hash: BytesN<32>,
        exit_pk: BytesN<32>,
        to: Address,
        signature: BytesN<64>,
    ) {
        for v in [&rho, &nk, &pk_hash] {
            canonical(&e, v);
        }
        if !cfg!(feature = "weak-exit-zero") && amount == 0 {
            fail(&e, Error::ZeroAmount);
        }
        // A larger position would walk the same path and give a new nullifier.
        if !cfg!(feature = "weak-exit-position") && position >> DEPTH != 0 {
            fail(&e, Error::BadPath);
        }
        if path.len() != DEPTH {
            fail(&e, Error::BadPath);
        }
        let me = e.current_contract_address();
        if !cfg!(feature = "weak-self-pay") && to == me {
            fail(&e, Error::PayToSelf);
        }
        if !cfg!(feature = "weak-exit-signature") {
            let message = exit_message(&e, asset, amount, &rho, position, &to);
            e.crypto().ed25519_verify(&exit_pk, &message, &signature);
        }

        let mut h = Hashes::new(&e);
        let exit_hash = digest(&e, &Bytes::from_array(&e, &exit_pk.to_array()));
        let nk_hash = h.h2(small(&e, NKH), int(&e, &nk));
        let owner = h.h4(small(&e, OWNER), int(&e, &exit_hash), nk_hash, int(&e, &pk_hash));
        let oc = h.h3(small(&e, OC), owner, int(&e, &rho));
        let mut node = h.h4(small(&e, NOTE), small(&e, asset), amount_word(&e, amount), oc);
        for (i, sibling) in path.iter().enumerate() {
            canonical(&e, &sibling);
            let sibling = int(&e, &sibling);
            node = if (position >> i) & 1 == 0 { h.h2(node, sibling) } else { h.h2(sibling, node) };
        }
        if !cfg!(feature = "weak-root-check") && !tree::known(&e, &word(&e, &node)) {
            fail(&e, Error::UnknownRoot);
        }
        let nf = h.h4(small(&e, NF), int(&e, &nk), int(&e, &rho), small(&e, position));
        mark_spent(&e, &word(&e, &nf));
        let config = config(&e);
        let token = token(&e, &config, asset);
        take(&e, asset, amount);
        token.transfer(&me, &to, &(amount as i128));
        keep_instance(&e);
    }

    /// Stops or restarts pay-ins. Nothing else can be stopped.
    pub fn set_pay_ins_paused(e: Env, paused: bool) {
        if !cfg!(feature = "weak-pauser-auth") {
            config(&e).pauser.require_auth();
        }
        e.storage().instance().set(&Key::Paused, &paused);
        keep_instance(&e);
    }

    /// Lengthens the life of the pool and of `count` notes. Anybody may call.
    pub fn keep_alive(e: Env, from_position: u32, count: u32) {
        let made = tree::load(&e).count;
        let end = from_position.saturating_add(count.min(KEEP_AT_MOST)).min(made);
        for i in from_position..end {
            keep(&e, &Key::Note(i));
        }
        keep(&e, &Key::Tree);
        keep(&e, &Key::Roots);
        keep_instance(&e);
    }

    pub fn root(e: Env) -> BytesN<32> {
        tree::root(&e)
    }

    pub fn count(e: Env) -> u32 {
        tree::load(&e).count
    }

    pub fn note(e: Env, position: u32) -> Note {
        match e.storage().persistent().get(&Key::Note(position)) {
            Some(note) => note,
            None => fail(&e, Error::NoSuchNote),
        }
    }

    pub fn is_spent(e: Env, nf: BytesN<32>) -> bool {
        canonical(&e, &nf);
        e.storage().persistent().has(&Key::Spent(nf))
    }

    pub fn known_root(e: Env, r: BytesN<32>) -> bool {
        tree::known(&e, &r)
    }

    pub fn total(e: Env, asset: u32) -> i128 {
        total(&e, asset)
    }

    pub fn config(e: Env) -> State {
        State {
            config: config(&e),
            pay_ins_paused: e.storage().instance().get(&Key::Paused).unwrap_or(true),
        }
    }
}

/// Present only in a build with protections removed.
#[cfg(feature = "weakened")]
#[contractimpl]
impl Pool {
    pub fn weakened_build(_e: Env) -> bool {
        true
    }
}

fn config(e: &Env) -> Config {
    e.storage().instance().get(&Key::Config).unwrap()
}

fn token<'a>(e: &Env, config: &Config, asset: u32) -> TokenClient<'a> {
    match asset.checked_sub(1).and_then(|i| config.tokens.get(i)) {
        Some(address) => TokenClient::new(e, &address),
        None => fail(e, Error::UnknownAsset),
    }
}

fn total(e: &Env, asset: u32) -> i128 {
    match e.storage().instance().get(&Key::Total(asset)) {
        Some(total) => total,
        None => fail(e, Error::UnknownAsset),
    }
}

/// Money leaving. The pool never counts less than nothing for an asset.
fn take(e: &Env, asset: u32, amount: u64) {
    let left = total(e, asset) - amount as i128;
    if !cfg!(feature = "weak-total-check") && left < 0 {
        fail(e, Error::TotalTooLow);
    }
    e.storage().instance().set(&Key::Total(asset), &left);
}

/// Records a nullifier; refuses one already there. Persistent: an archived entry
/// cannot be read as absent, it has to be restored first.
fn mark_spent(e: &Env, nf: &BytesN<32>) {
    let key = Key::Spent(nf.clone());
    #[cfg(not(feature = "weak-temporary-spent"))]
    {
        let s = e.storage().persistent();
        if !cfg!(feature = "weak-spent-check") && s.has(&key) {
            fail(e, Error::AlreadySpent);
        }
        s.set(&key, &());
        keep(e, &key);
    }
    #[cfg(feature = "weak-temporary-spent")]
    {
        let s = e.storage().temporary();
        if s.has(&key) {
            fail(e, Error::AlreadySpent);
        }
        s.set(&key, &());
    }
}

/// XDR of (network id, this contract, side), so a proof works in one place only.
fn ext(e: &Env, side: &Side) -> BytesN<32> {
    if cfg!(feature = "weak-ext-binding") {
        return digest(e, &Bytes::from_array(e, b"unbound"));
    }
    digest(e, &(e.ledger().network_id(), e.current_contract_address(), side.clone()).to_xdr(e))
}

fn exit_message(
    e: &Env,
    asset: u32,
    amount: u64,
    rho: &BytesN<32>,
    position: u32,
    to: &Address,
) -> Bytes {
    let what = String::from_str(e, "Sync open exit");
    let mut network = e.ledger().network_id();
    let mut pool = e.current_contract_address();
    if cfg!(feature = "weak-exit-domain") {
        network = BytesN::from_array(e, &[0; 32]);
        pool = to.clone();
    }
    let signed_to = if cfg!(feature = "weak-exit-to") { pool.clone() } else { to.clone() };
    let data = (what, network, pool, asset, amount, rho.clone(), position, signed_to).to_xdr(e);
    Bytes::from_array(e, &e.crypto().sha256(&data).to_array())
}

fn verify(e: &Env, proof: &Proof, inputs: &Vec<BytesN<32>>) {
    let key: VerifyingKey = e.storage().instance().get(&Key::Verifier).unwrap();
    let bls = e.crypto().bls12_381();
    let mut points = Vec::new(e);
    let mut scalars = Vec::new(e);
    for (i, x) in inputs.iter().enumerate() {
        points.push_back(Bls12381G1Affine::from_bytes(key.ic.get_unchecked(i as u32 + 1)));
        scalars.push_back(Bls12381Fr::from_bytes(x));
    }
    let sum = bls.g1_msm(points, scalars);
    let vk_x = bls.g1_add(&Bls12381G1Affine::from_bytes(key.ic.get_unchecked(0)), &sum);
    let g1 = vec![
        e,
        Bls12381G1Affine::from_bytes(proof.a.clone()),
        Bls12381G1Affine::from_bytes(key.alpha_neg),
        vk_x,
        Bls12381G1Affine::from_bytes(proof.c.clone()),
    ];
    let g2 = vec![
        e,
        Bls12381G2Affine::from_bytes(proof.b.clone()),
        Bls12381G2Affine::from_bytes(key.beta),
        Bls12381G2Affine::from_bytes(key.gamma_neg),
        Bls12381G2Affine::from_bytes(key.delta_neg),
    ];
    if !bls.pairing_check(g1, g2) && !cfg!(feature = "weak-proof") {
        fail(e, Error::BadProof);
    }
}

/// The two new leaves of a spend, as 32-byte values.
struct Made([BytesN<32>; 2]);

/// Checks one spend, records its nullifiers and pays what it takes out.
fn apply(e: &Env, s: &Spend) -> Made {
    if s.inputs.len() != 7 {
        fail(e, Error::InputCount);
    }
    for x in s.inputs.iter() {
        canonical(e, &x);
    }
    if !cfg!(feature = "weak-sealed-count") && s.side.sealed.len() != 2 {
        fail(e, Error::SealedCount);
    }
    if !cfg!(feature = "weak-deadline") && e.ledger().timestamp() > s.side.deadline {
        fail(e, Error::Expired);
    }
    let get = |i: u32| s.inputs.get_unchecked(i);
    if !cfg!(feature = "weak-root-check") && !tree::known(e, &get(0)) {
        fail(e, Error::UnknownRoot);
    }
    let out = number(e, &get(5));
    let asset = number(e, &get(6));
    if !cfg!(feature = "weak-full-read") && asset > u32::MAX as u64 {
        fail(e, Error::NumberTooLarge);
    }
    let asset = asset as u32;

    let mut full = s.inputs.clone();
    full.push_back(ext(e, &s.side));
    verify(e, &s.proof, &full);

    // The second call refuses the same note in both inputs.
    mark_spent(e, &get(1));
    mark_spent(e, &get(2));

    let fee = s.side.fee;
    if !cfg!(feature = "weak-fee-check") && fee > out {
        fail(e, Error::FeeAboveAmount);
    }
    if out > 0 || fee > 0 {
        let config = config(e);
        let token = token(e, &config, asset);
        let me = e.current_contract_address();
        take(e, asset, out);
        let pay = |to: &Option<Address>, amount: u64, missing: Error| {
            let Some(to) = to else { fail(e, missing) };
            if !cfg!(feature = "weak-self-pay") && *to == me {
                fail(e, Error::PayToSelf);
            }
            token.transfer(&me, to, &(amount as i128));
        };
        if fee > 0 {
            pay(&s.side.relayer, fee, Error::NoRelayer);
        }
        if out > fee {
            pay(&s.side.recipient, out - fee, Error::NoRecipient);
        }
    }
    Made([get(3), get(4)])
}

/// Adds the new notes of one or two spends in one go. Returns the first position.
fn add(e: &Env, spends: &[([BytesN<32>; 2], &Side)]) -> u32 {
    let mut h = Hashes::new(e);
    let zero = small(e, 0);
    let mut leaves = [zero.clone(), zero.clone(), zero.clone(), zero];
    let mut n = 0;
    for (made, _) in spends {
        for leaf in made {
            leaves[n] = int(e, leaf);
            n += 1;
        }
    }
    let start = tree::append(e, &mut h, &leaves[..n]);
    let mut at = start;
    for (made, side) in spends {
        for (i, leaf) in made.iter().enumerate() {
            let sealed = side.sealed.get(i as u32).unwrap_or(BytesN::from_array(e, &[0; 176]));
            store(e, at, leaf.clone(), sealed);
            at += 1;
        }
    }
    keep_instance(e);
    start
}

fn store(e: &Env, position: u32, leaf: BytesN<32>, sealed: BytesN<176>) {
    let key = Key::Note(position);
    e.storage().persistent().set(&key, &Note { leaf, sealed });
    keep(e, &key);
}
