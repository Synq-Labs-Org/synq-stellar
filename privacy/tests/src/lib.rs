//! The test world: the built pool WASM in the local Soroban host with mainnet
//! per-transaction limits on, two real token contracts and real proofs.
//!
//! The proving key here comes from a fixed seed. Anyone can forge proofs with
//! it. It exists only inside this test crate; the shipped key is made by
//! `setup` from system randomness.
use ark_bls12_381::Bls12_381;
use ark_ff::{PrimeField, UniformRand};
use ark_groth16::{Groth16, ProvingKey};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystem, OptimizationGoal};
use ark_std::rand::{rngs::StdRng, SeedableRng};
use ed25519_dalek::{Signer, SigningKey};
use private_circuit::{
    sig,
    transact::Transact,
    wallet::{self, be32, Keys, Note, Spend},
    wire::{self, PoolKey},
    Fr, JubjubScalar, DEPTH,
};
pub use private_pool::{Error, PoolClient, Proof, Side, Spend as Call, VerifyingKey};
use soroban_sdk::{
    testutils::{cost_estimate::NetworkInvocationResourceLimits, Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, InvokeError, String as SString, Vec as SVec,
};
use std::{path::PathBuf, sync::OnceLock};

pub const NOW: u64 = 1_800_000_000;
pub const UNIT: u64 = 10_000_000;
pub const XLM: u64 = 1;
pub const USD: u64 = 2;
pub const MAX_PAY_IN: i128 = 1_000_000 * UNIT as i128;
pub const MAX_TOTAL: i128 = 5_000_000 * UNIT as i128;

pub fn f(v: u64) -> Fr {
    Fr::from(v)
}

/// TEST ONLY: a proving key anyone can reproduce, and so forge with.
pub fn test_only_seeded_key() -> &'static ProvingKey<Bls12_381> {
    static KEY: OnceLock<ProvingKey<Bls12_381>> = OnceLock::new();
    KEY.get_or_init(|| {
        let mut rng = StdRng::seed_from_u64(0x7E57);
        Groth16::<Bls12_381>::generate_random_parameters_with_reduction(Transact::default(), &mut rng)
            .unwrap()
    })
}

/// Which build of the pool to run: POOL_WASM names a weakened one.
pub fn pool_wasm() -> Vec<u8> {
    let name = std::env::var("POOL_WASM").unwrap_or_else(|_| "shipped".into());
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../target/pool-wasm")
        .join(name)
        .join("private_pool.wasm");
    std::fs::read(&path)
        .unwrap_or_else(|e| panic!("{}: {e} (run scripts/build-pool.sh)", path.display()))
}

pub fn new_env() -> Env {
    let e = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.ledger().with_mut(|l| {
        l.timestamp = NOW;
        l.sequence_number = 1000;
        l.network_id = [7; 32];
        // The network's longest entry life: 180 days of 5 s ledgers.
        l.max_entry_ttl = 3_110_400;
    });
    e.cost_estimate().enforce_resource_limits(NetworkInvocationResourceLimits::mainnet());
    e
}

pub fn be(e: &Env, v: Fr) -> BytesN<32> {
    BytesN::from_array(e, &be32(v))
}
pub fn fr(b: &BytesN<32>) -> Fr {
    Fr::from_be_bytes_mod_order(&b.to_array())
}
pub fn sealed(e: &Env, fill: u8) -> BytesN<176> {
    let mut a = [fill; 176];
    a[0] = 0xA0;
    a[175] = fill ^ 0x5A;
    BytesN::from_array(e, &a)
}

/// One person's private wallet.
#[derive(Clone)]
pub struct Wallet {
    pub keys: Keys,
    pub exit: SigningKey,
}

impl Wallet {
    pub fn new(seed: u8) -> Wallet {
        let exit = SigningKey::from_bytes(&[seed.wrapping_add(100); 32]);
        let keys =
            Keys::derive(&[seed; 64], &[seed.wrapping_add(50); 64], exit.verifying_key().as_bytes());
        Wallet { keys, exit }
    }
    pub fn owner(&self) -> Fr {
        self.keys.owner()
    }
    pub fn oc(&self, rho: u64) -> Fr {
        wallet::oc(self.owner(), f(rho))
    }
    pub fn pk_hash(&self) -> Fr {
        wallet::pk_hash(&self.keys.pk())
    }
}

pub fn verifying_key(e: &Env, pk: &ProvingKey<Bls12_381>) -> VerifyingKey {
    let key = PoolKey::new(&pk.vk);
    let mut ic = SVec::new(e);
    for p in &key.ic {
        ic.push_back(BytesN::from_array(e, p));
    }
    VerifyingKey {
        alpha_neg: BytesN::from_array(e, &key.alpha_neg),
        beta: BytesN::from_array(e, &key.beta),
        gamma_neg: BytesN::from_array(e, &key.gamma_neg),
        delta_neg: BytesN::from_array(e, &key.delta_neg),
        ic,
    }
}

/// A proof for any witness, honest or not. A false witness gives a proof that
/// does not verify, which the pool must refuse.
pub fn prove(e: &Env, w: &Transact) -> Proof {
    let mut rng = StdRng::seed_from_u64(0x9120);
    let p = Groth16::<Bls12_381>::create_random_proof_with_reduction(
        w.clone(),
        test_only_seeded_key(),
        &mut rng,
    )
    .unwrap();
    let (a, b, c) = wire::proof_bytes(&p);
    Proof {
        a: BytesN::from_array(e, &a),
        b: BytesN::from_array(e, &b),
        c: BytesN::from_array(e, &c),
    }
}

pub fn satisfied(w: &Transact) -> bool {
    let cs = ConstraintSystem::<Fr>::new_ref();
    cs.set_optimization_goal(OptimizationGoal::Constraints);
    w.clone().generate_constraints(cs.clone()).unwrap();
    cs.finalize();
    cs.is_satisfied().unwrap()
}

/// Sign the witness's public values again (after a test changed them).
pub fn resign(w: &mut Transact, sk: JubjubScalar) {
    w.sig = sig::sign(sk, JubjubScalar::from(0x1234_5678u64), wallet::message(&w.public));
}

pub fn call_of(e: &Env, w: &Transact, side: Side) -> Call {
    let mut inputs = SVec::new(e);
    for v in &w.public[..7] {
        inputs.push_back(be(e, *v));
    }
    Call { proof: prove(e, w), inputs, side }
}

/// The exact refusal wanted, so a test cannot pass for another reason.
pub fn refused<T: std::fmt::Debug, C: std::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
    want: Error,
) {
    match r {
        Err(Ok(got)) => assert_eq!(
            got,
            soroban_sdk::Error::from_contract_error(want as u32),
            "refused, but not with {want:?}"
        ),
        other => panic!("wanted {want:?}, got {other:?}"),
    }
}

pub struct World {
    pub e: Env,
    pub pool: Address,
    pub tokens: [Address; 2],
    pub pauser: Address,
    /// Our own copy of every leaf, as a wallet keeps it.
    pub leaves: Vec<Fr>,
    /// What the last pay-in or transact used.
    pub last: String,
}

impl World {
    pub fn new() -> World {
        let e = new_env();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let tokens =
            [(); 2].map(|_| e.register_stellar_asset_contract_v2(admin.clone()).address());
        let pauser = Address::generate(&e);
        let pool = Self::deploy(&e, &tokens, &pauser, MAX_PAY_IN, MAX_TOTAL);
        World { e, pool, tokens, pauser, leaves: Vec::new(), last: String::new() }
    }

    pub fn deploy(e: &Env, tokens: &[Address], pauser: &Address, pay_in: i128, total: i128) -> Address {
        let list = SVec::from_iter(e, tokens.iter().cloned());
        let pay_ins = SVec::from_iter(e, tokens.iter().map(|_| pay_in));
        let totals = SVec::from_iter(e, tokens.iter().map(|_| total));
        e.register(
            pool_wasm().as_slice(),
            (verifying_key(e, test_only_seeded_key()), list, pay_ins, totals, pauser.clone()),
        )
    }

    /// Another pool with the same key, tokens and history of leaves.
    pub fn twin(&self) -> World {
        let pool = Self::deploy(&self.e, &self.tokens, &self.pauser, MAX_PAY_IN, MAX_TOTAL);
        World {
            e: self.e.clone(),
            pool,
            tokens: self.tokens.clone(),
            pauser: self.pauser.clone(),
            leaves: Vec::new(),
            last: String::new(),
        }
    }

    pub fn client(&self) -> PoolClient<'_> {
        PoolClient::new(&self.e, &self.pool)
    }
    pub fn token(&self, asset: u64) -> TokenClient<'_> {
        TokenClient::new(&self.e, &self.tokens[asset as usize - 1])
    }
    pub fn mint(&self, asset: u64, to: &Address, amount: i128) {
        StellarAssetClient::new(&self.e, &self.tokens[asset as usize - 1]).mint(to, &amount);
    }
    pub fn balance(&self, asset: u64, of: &Address) -> i128 {
        self.token(asset).balance(of)
    }
    pub fn total(&self, asset: u64) -> i128 {
        self.client().total(&(asset as u32))
    }
    pub fn somebody(&self) -> Address {
        Address::generate(&self.e)
    }

    pub fn root(&self) -> Fr {
        wallet::root(&self.leaves)
    }
    pub fn agree(&self) {
        assert_eq!(fr(&self.client().root()), self.root(), "pool and wallet trees agree");
        assert_eq!(self.client().count() as usize, self.leaves.len());
    }

    fn note_at(&self, position: u64, amount: u64, rho: Fr) -> Note {
        Note { amount, rho, position, path: wallet::walk(&self.leaves, position).1 }
    }

    /// The same note with its path brought up to date.
    pub fn fresh(&self, n: Note) -> Note {
        self.note_at(n.position, n.amount, n.rho)
    }

    /// Pay in from a new public account.
    pub fn fund(&mut self, to: &Wallet, asset: u64, amount: u64, rho: u64) -> Note {
        let from = self.somebody();
        self.mint(asset, &from, amount as i128);
        let oc = to.oc(rho);
        let position = self.client().pay_in(
            &from,
            &(asset as u32),
            &amount,
            &be(&self.e, oc),
            &sealed(&self.e, rho as u8),
        ) as u64;
        self.last = self.used();
        assert_eq!(position as usize, self.leaves.len());
        self.leaves.push(wallet::leaf(asset, amount, oc));
        self.agree();
        self.note_at(position, amount, f(rho))
    }

    pub fn side(&self, fee: u64, recipient: Option<Address>) -> Side {
        Side {
            recipient,
            relayer: (fee > 0).then(|| self.somebody()),
            fee,
            deadline: NOW + 600,
            sealed: SVec::from_array(&self.e, [sealed(&self.e, 1), sealed(&self.e, 2)]),
            require_leaf: None,
        }
    }

    pub fn ext_of(e: &Env, pool: &Address, side: &Side) -> Fr {
        let data: Bytes = (e.ledger().network_id(), pool.clone(), side.clone()).to_xdr(e);
        let mut a = e.crypto().sha256(&data).to_array();
        a[0] = 0;
        Fr::from_be_bytes_mod_order(&a)
    }

    /// The witness an honest wallet makes.
    #[allow(clippy::too_many_arguments)]
    pub fn witness(
        &self,
        who: &Wallet,
        asset: u64,
        inputs: [Option<Note>; 2],
        outputs: [(u64, Fr); 2],
        pub_out: u64,
        side: &Side,
    ) -> Transact {
        let mut rng = StdRng::seed_from_u64(0xD1CE ^ self.leaves.len() as u64);
        let _ = Fr::rand(&mut rng);
        Spend {
            keys: who.keys,
            asset,
            inputs,
            outputs,
            pub_out,
            pub_asset: asset,
            root: self.root(),
            ext: Self::ext_of(&self.e, &self.pool, side),
        }
        .build(&mut rng)
        .unwrap()
    }

    /// One proven call ready to send.
    #[allow(clippy::too_many_arguments)]
    pub fn spend(
        &self,
        who: &Wallet,
        asset: u64,
        inputs: [Option<Note>; 2],
        outputs: [(u64, Fr); 2],
        pub_out: u64,
        side: Side,
    ) -> Call {
        call_of(&self.e, &self.witness(who, asset, inputs, outputs, pub_out, &side), side)
    }

    /// Keep our copy in step after a call that added these spends' notes.
    pub fn follow(&mut self, calls: &[&Call]) {
        for c in calls {
            self.leaves.push(fr(&c.inputs.get_unchecked(3)));
            self.leaves.push(fr(&c.inputs.get_unchecked(4)));
        }
        self.agree();
    }

    pub fn send(&mut self, call: &Call) -> u32 {
        let at = self.client().transact(call);
        self.last = self.used();
        self.follow(&[call]);
        at
    }

    /// The note a spend made at `position`.
    pub fn made(&self, position: u64, amount: u64, rho: u64) -> Note {
        self.note_at(position, amount, f(rho))
    }

    pub fn exit(&self, who: &Wallet, asset: u64, note: &Note, to: &Address) -> Exit {
        let n = self.fresh(*note);
        let e = &self.e;
        let mut x = Exit {
            asset: asset as u32,
            amount: n.amount,
            rho: be(e, n.rho),
            position: n.position as u32,
            path: SVec::from_iter(e, n.path.iter().map(|v| be(e, *v))),
            nk: be(e, who.keys.nk),
            pk_hash: be(e, who.pk_hash()),
            exit_pk: BytesN::from_array(e, who.exit.verifying_key().as_bytes()),
            to: to.clone(),
            signature: BytesN::from_array(e, &[0; 64]),
        };
        x.signature = self.sign_exit(who, &x);
        x
    }

    /// What the wallet signs for the open exit.
    pub fn sign_exit(&self, who: &Wallet, x: &Exit) -> BytesN<64> {
        let e = &self.e;
        let data: Bytes = (
            SString::from_str(e, "Sync open exit"),
            e.ledger().network_id(),
            self.pool.clone(),
            x.asset,
            x.amount,
            x.rho.clone(),
            x.position,
            x.to.clone(),
        )
            .to_xdr(e);
        let digest = e.crypto().sha256(&data).to_array();
        BytesN::from_array(e, &who.exit.sign(&digest).to_bytes())
    }

    pub fn try_exit(
        &self,
        x: &Exit,
    ) -> Result<
        Result<(), soroban_sdk::ConversionError>,
        Result<soroban_sdk::Error, InvokeError>,
    > {
        self.client().try_open_exit(
            &x.asset,
            &x.amount,
            &x.rho,
            &x.position,
            &x.path,
            &x.nk,
            &x.pk_hash,
            &x.exit_pk,
            &x.to,
            &x.signature,
        )
    }

    pub fn measure_last(&self, label: &str) {
        println!("MEASURE {label}: {}", self.last);
    }

    /// What the call just made used.
    pub fn measure(&self, label: &str) {
        println!("MEASURE {label}: {}", self.used());
    }

    pub fn used(&self) -> String {
        let r = self.e.cost_estimate().resources();
        format!(
            "instructions={} memory={} footprint={} disk_read={} writes={} write_bytes={} event_bytes={} fee_stroops={} of_which_rent={}",
            r.instructions,
            r.mem_bytes,
            r.disk_read_entries + r.memory_read_entries + r.write_entries,
            r.disk_read_entries,
            r.write_entries,
            r.write_bytes,
            r.contract_events_size_bytes,
            self.e.cost_estimate().fee().total,
            self.e.cost_estimate().fee().persistent_entry_rent
        )
    }
}

impl Default for World {
    fn default() -> Self {
        Self::new()
    }
}

/// The arguments of one `open_exit`.
#[derive(Clone, Debug)]
pub struct Exit {
    pub asset: u32,
    pub amount: u64,
    pub rho: BytesN<32>,
    pub position: u32,
    pub path: SVec<BytesN<32>>,
    pub nk: BytesN<32>,
    pub pk_hash: BytesN<32>,
    pub exit_pk: BytesN<32>,
    pub to: Address,
    pub signature: BytesN<64>,
}

pub const PATH: usize = DEPTH;

/// A pool with 1,000 XLM of other people's money and Ann's 100 XLM note.
pub struct One {
    pub w: World,
    pub ann: Wallet,
    pub note: Note,
}

pub fn one() -> One {
    let mut w = World::new();
    let ann = Wallet::new(1);
    w.fund(&Wallet::new(9), XLM, 1000 * UNIT, 900);
    let note = w.fund(&ann, XLM, 100 * UNIT, 11);
    One { w, ann, note }
}

impl One {
    /// Ann spends her whole note: `pub_out` in the open, the rest back to her.
    pub fn outputs(&self, pub_out: u64) -> [(u64, Fr); 2] {
        [(self.note.amount - pub_out, self.ann.oc(2)), (0, self.ann.oc(3))]
    }
    pub fn witness(&self, pub_out: u64, side: &Side) -> Transact {
        self.w.witness(
            &self.ann,
            XLM,
            [Some(self.w.fresh(self.note)), None],
            self.outputs(pub_out),
            pub_out,
            side,
        )
    }
    pub fn call(&self, pub_out: u64, side: Side) -> Call {
        call_of(&self.w.e, &self.witness(pub_out, &side), side)
    }
}

/// `value + field size * times`, or `None` when it no longer fits in 32 bytes.
pub fn plus_r(e: &Env, x: &BytesN<32>, times: u32) -> Option<BytesN<32>> {
    let mut r = be32(-f(1));
    r[31] += 1;
    let mut v = x.to_array();
    for _ in 0..times {
        v = add(v, r)?;
    }
    Some(BytesN::from_array(e, &v))
}

pub fn plus_2_128(e: &Env, x: &BytesN<32>) -> Option<BytesN<32>> {
    let mut b = [0u8; 32];
    b[15] = 1;
    add(x.to_array(), b).map(|v| BytesN::from_array(e, &v))
}

fn add(a: [u8; 32], b: [u8; 32]) -> Option<[u8; 32]> {
    let mut out = [0u8; 32];
    let mut carry = 0u16;
    for i in (0..32).rev() {
        let s = a[i] as u16 + b[i] as u16 + carry;
        out[i] = s as u8;
        carry = s >> 8;
    }
    (carry == 0).then_some(out)
}

/// The field size itself, and the largest 32 bytes.
pub fn too_big(e: &Env) -> [BytesN<32>; 2] {
    [plus_r(e, &BytesN::from_array(e, &[0; 32]), 1).unwrap(), BytesN::from_array(e, &[0xff; 32])]
}
