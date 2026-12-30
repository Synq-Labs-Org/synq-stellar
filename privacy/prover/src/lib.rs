//! The wallet's prover. Objects in and out; 32-byte values are 64 hex
//! characters, big-endian; amounts are decimal strings. Nothing here logs, and
//! no error message carries a value that was passed in.
use ark_groth16::{Groth16, ProvingKey};
use ark_serialize::CanonicalDeserialize;
use ark_std::rand::{rngs::StdRng, SeedableRng};
use private_circuit::{
    wallet::{self, be32, Keys, Note, Spend},
    wire::{self, PoolKey},
    Bls12_381, Fr, DEPTH, WEAKENED,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const _: () = assert!(!WEAKENED, "the prover is never built for a weakened circuit");

type R<T> = Result<T, JsError>;

fn err(m: &str) -> JsError {
    JsError::new(m)
}

fn read<T: DeserializeOwned>(v: &JsValue) -> R<T> {
    let text = js_sys::JSON::stringify(v)
        .ok()
        .and_then(|s| s.as_string())
        .ok_or_else(|| err("not a plain object"))?;
    // The parser's own message can repeat a value, so only its place is kept.
    serde_json::from_str(&text).map_err(|e| err(&format!("wrong shape of input near column {}", e.column())))
}

fn give<T: Serialize>(v: &T) -> R<JsValue> {
    let text = serde_json::to_string(v).map_err(|_| err("cannot write the result"))?;
    js_sys::JSON::parse(&text).map_err(|_| err("cannot write the result"))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn unhex<const N: usize>(s: &str, name: &str) -> R<[u8; N]> {
    let bad = || err(&format!("{name}: expected {} hex characters", 2 * N));
    let b = s.as_bytes();
    if b.len() != 2 * N {
        return Err(bad());
    }
    let digit = |c: u8| (c as char).to_digit(16).ok_or_else(bad);
    let mut out = [0u8; N];
    for i in 0..N {
        out[i] = (digit(b[2 * i])? * 16 + digit(b[2 * i + 1])?) as u8;
    }
    Ok(out)
}
fn field(s: &str, name: &str) -> R<Fr> {
    wire::field(&unhex::<32>(s, name)?).ok_or_else(|| err(&format!("{name}: not below the field size")))
}
fn show(v: Fr) -> String {
    hex(&be32(v))
}
/// A whole number written as decimal digits only.
fn decimal(s: &str, name: &str) -> R<u64> {
    let digits = !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
    s.parse().ok().filter(|_| digits).ok_or_else(|| err(&format!("{name}: not a u64 decimal string")))
}
/// Asset ids and positions may be given as a number or a decimal string.
#[derive(Deserialize)]
#[serde(untagged)]
enum Number {
    N(u64),
    S(String),
}
impl Number {
    fn get(&self, name: &str) -> R<u64> {
        match self {
            Number::N(n) => Ok(*n),
            Number::S(s) => decimal(s, name),
        }
    }
}

fn path_of(v: &[String]) -> R<[Fr; DEPTH]> {
    let v: Vec<Fr> = v.iter().map(|s| field(s, "path")).collect::<R<_>>()?;
    v.try_into().map_err(|_| err("path: expected 20 values"))
}

// ---------------------------------------------------------------- keys

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeriveIn {
    nk64: String,
    spend64: String,
    exit_pk: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Xy {
    x: String,
    y: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeriveOut {
    nk: String,
    spend_public: Xy,
    pk_hash: String,
    owner: String,
}

fn keys(nk64: &str, spend64: &str, exit_pk: &str) -> R<Keys> {
    Ok(Keys::derive(&unhex(nk64, "nk64")?, &unhex(spend64, "spend64")?, &unhex(exit_pk, "exitPk")?))
}

#[wasm_bindgen]
pub fn derive(input: JsValue) -> R<JsValue> {
    let i: DeriveIn = read(&input)?;
    let k = keys(&i.nk64, &i.spend64, &i.exit_pk)?;
    let pk = k.pk();
    give(&DeriveOut {
        nk: show(k.nk),
        spend_public: Xy { x: show(pk.x), y: show(pk.y) },
        pk_hash: show(wallet::pk_hash(&pk)),
        owner: show(k.owner()),
    })
}

// ---------------------------------------------------------------- hashes

#[wasm_bindgen]
pub fn oc(owner: &str, rho: &str) -> R<String> {
    Ok(show(wallet::oc(field(owner, "owner")?, field(rho, "rho")?)))
}

#[wasm_bindgen]
pub fn leaf(asset: u32, amount: &str, oc: &str) -> R<String> {
    Ok(show(wallet::leaf(asset as u64, decimal(amount, "amount")?, field(oc, "oc")?)))
}

fn position_of(v: &JsValue) -> R<u64> {
    let n: Number = read(v)?;
    let n = n.get("position")?;
    if n >> DEPTH != 0 {
        return Err(err("position: outside the tree"));
    }
    Ok(n)
}

/// The nullifier of a note that holds money.
#[wasm_bindgen]
pub fn nullifier(nk: &str, rho: &str, position: JsValue) -> R<String> {
    Ok(show(wallet::nullifier(field(nk, "nk")?, field(rho, "rho")?, position_of(&position)?)))
}

fn leaves_of(v: &JsValue) -> R<Vec<Fr>> {
    let v: Vec<String> = read(v)?;
    if v.len() > 1 << DEPTH {
        return Err(err("leaves: more than the tree holds"));
    }
    v.iter().map(|s| field(s, "leaves")).collect()
}

#[wasm_bindgen]
pub fn root(leaves: JsValue) -> R<String> {
    Ok(show(wallet::root(&leaves_of(&leaves)?)))
}

#[wasm_bindgen]
pub fn path(leaves: JsValue, position: JsValue) -> R<JsValue> {
    let (_, path) = wallet::walk(&leaves_of(&leaves)?, position_of(&position)?);
    give(&path.iter().map(|v| show(*v)).collect::<Vec<_>>())
}

// ---------------------------------------------------------------- proofs

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoteIn {
    amount: String,
    rho: String,
    position: Number,
    path: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OutputIn {
    amount: String,
    oc: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpendIn {
    nk64: String,
    spend64: String,
    exit_pk: String,
    asset: Number,
    inputs: [Option<NoteIn>; 2],
    outputs: [OutputIn; 2],
    pub_out: String,
    pub_asset: Number,
    root: String,
    ext: String,
}
#[derive(Serialize, Deserialize)]
struct ProofHex {
    a: String,
    b: String,
    c: String,
}
#[derive(Serialize)]
struct SpendOut {
    proof: ProofHex,
    inputs: Vec<String>,
}

fn request(i: SpendIn) -> R<Spend> {
    let note = |n: &NoteIn| -> R<Note> {
        Ok(Note {
            amount: decimal(&n.amount, "inputs.amount")?,
            rho: field(&n.rho, "inputs.rho")?,
            position: n.position.get("inputs.position")?,
            path: path_of(&n.path)?,
        })
    };
    let out = |o: &OutputIn| -> R<(u64, Fr)> {
        Ok((decimal(&o.amount, "outputs.amount")?, field(&o.oc, "outputs.oc")?))
    };
    let asset = |n: &Number, name: &str| -> R<u64> {
        let v = n.get(name)?;
        u32::try_from(v).map(u64::from).map_err(|_| err(&format!("{name}: not a u32")))
    };
    Ok(Spend {
        keys: keys(&i.nk64, &i.spend64, &i.exit_pk)?,
        asset: asset(&i.asset, "asset")?,
        inputs: [
            i.inputs[0].as_ref().map(note).transpose()?,
            i.inputs[1].as_ref().map(note).transpose()?,
        ],
        outputs: [out(&i.outputs[0])?, out(&i.outputs[1])?],
        pub_out: decimal(&i.pub_out, "pubOut")?,
        pub_asset: asset(&i.pub_asset, "pubAsset")?,
        root: field(&i.root, "root")?,
        ext: field(&i.ext, "ext")?,
    })
}

fn system_rng() -> R<StdRng> {
    let mut seed = [0u8; 32];
    getrandom::getrandom(&mut seed).map_err(|_| err("no system randomness"))?;
    Ok(StdRng::from_seed(seed))
}

#[wasm_bindgen]
pub struct Prover {
    pk: ProvingKey<Bls12_381>,
}

#[wasm_bindgen]
impl Prover {
    /// Takes the bytes of `transact.pk`. Check them against the manifest's
    /// SHA-256 first: the points are not checked again here.
    #[wasm_bindgen(constructor)]
    pub fn new(proving_key: &[u8]) -> R<Prover> {
        let pk = ProvingKey::deserialize_uncompressed_unchecked(proving_key)
            .map_err(|_| err("not a proving key"))?;
        Ok(Prover { pk })
    }

    /// Makes a proof for one spend and checks it before handing it back.
    pub fn spend(&self, input: JsValue) -> R<JsValue> {
        let spend = request(read(&input)?)?;
        let mut rng = system_rng()?;
        let witness = spend.build(&mut rng).map_err(err)?;
        let public = witness.public;
        let proof = Groth16::<Bls12_381>::create_random_proof_with_reduction(witness, &self.pk, &mut rng)
            .map_err(|_| err("proving failed"))?;
        let pvk = ark_groth16::prepare_verifying_key(&self.pk.vk);
        if !matches!(Groth16::<Bls12_381>::verify_proof(&pvk, &proof, &public), Ok(true)) {
            return Err(err("the proof does not check: the key does not fit, or the inputs are wrong"));
        }
        let (a, b, c) = wire::proof_bytes(&proof);
        give(&SpendOut {
            proof: ProofHex { a: hex(&a), b: hex(&b), c: hex(&c) },
            inputs: public[..7].iter().map(|v| show(*v)).collect(),
        })
    }
}

#[derive(Deserialize)]
struct KeyJson {
    alpha_neg: String,
    beta: String,
    gamma_neg: String,
    delta_neg: String,
    ic: Vec<String>,
}

fn key_bytes(b: &[u8]) -> Option<Vec<u8>> {
    if b.first() != Some(&b'{') {
        return Some(b.to_vec());
    }
    let k: KeyJson = serde_json::from_slice(b).ok()?;
    let mut text = k.alpha_neg + &k.beta + &k.gamma_neg + &k.delta_neg;
    text.extend(k.ic);
    if text.len() != 2 * wire::VK_BYTES || !text.is_ascii() {
        return None;
    }
    (0..wire::VK_BYTES).map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16).ok()).collect()
}

/// Checks a proof against `transact.vk.json` (its bytes) and all eight public
/// inputs. Anything malformed is simply not a proof.
#[wasm_bindgen]
pub fn verify(verifying_key: &[u8], proof: JsValue, inputs: JsValue) -> R<bool> {
    let proof: ProofHex = read(&proof)?;
    let inputs: Vec<String> = read(&inputs)?;
    if inputs.len() != 8 {
        return Err(err("inputs: expected 8 values"));
    }
    let vk = key_bytes(verifying_key).and_then(|b| PoolKey::read(&b)).ok_or_else(|| err("not a verifying key"))?;
    let public: Vec<Fr> = inputs.iter().map(|s| field(s, "inputs")).collect::<R<_>>()?;
    let proof = wire::proof_read(
        &unhex::<96>(&proof.a, "proof.a")?,
        &unhex::<192>(&proof.b, "proof.b")?,
        &unhex::<96>(&proof.c, "proof.c")?,
    );
    let Some(proof) = proof else { return Ok(false) };
    let pvk = ark_groth16::prepare_verifying_key(&vk);
    Ok(matches!(Groth16::<Bls12_381>::verify_proof(&pvk, &proof, &public), Ok(true)))
}
