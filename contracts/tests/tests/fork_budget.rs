//! What one vault call costs against testnet's per-transaction limits.
//!
//! LOCAL_UPSTREAM: ledger entries (the deployed DeFindex, Blend, Soroswap, Reflector, Chainlink, USDC and our
//! own testnet copy of Spectra, with their real WASM) are read from testnet on first use and cached in
//! `tests/fork/.cache`; everything runs in the local host. Nothing is sent. The vault, mandate, authority and
//! venues are the release WASM. Spectra markets, orders and balances made here exist only locally and are
//! developer-controlled. Auth is mocked, so no signature check (and no smart wallet) is counted.
//!
//! Build the release WASM (`stellar contract build --locked`), then
//! `cargo test -p sync-tests --features fork --test fork_budget -- --nocapture`.
//! Delete the cache to read current testnet state. A testnet reset removes these contracts.

mod adversarial;

use std::{cell::RefCell, collections::HashMap, io::Write, process::Command, rc::Rc, sync::Mutex};

use soroban_env_host::{
    budget::Budget,
    e2e_invoke::{invoke_host_function_in_recording_mode, RecordingInvocationAuthMode},
};
use soroban_sdk::testutils::{
    Address as _, BytesN as _, EnvTestConfig, HostError, Ledger as _, SnapshotSource,
    SnapshotSourceInput,
};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::{
    AccountId, ConfigSettingEntry, ConfigSettingId, ContractDataDurability, ContractEventBody,
    ContractExecutable, ContractId, Hash, HostFunction, InvokeContractArgs, LedgerEntry,
    LedgerEntryData, LedgerEntryExt, LedgerKey, LedgerKeyConfigSetting, LedgerKeyContractCode,
    LedgerKeyContractData, Limits, ReadXdr, ScAddress, ScVal, WriteXdr,
};
use soroban_sdk::{
    vec, Address, BytesN, Env, Executable, IntoVal, InvokeError, Symbol, TryFromVal, Val, Vec,
};
use sync_common::{action, Debt, MandateParams, NavQuote, PoolRule, Ticket};
use sync_group_vault::in_kind::ReceiptAmount;
use sync_group_vault::GroupVaultClient;
use sync_venue_spectra::external::{MakerTokenType, Order, OrderType, PtClient};

// ------------------------------------------------------------------ pins (scripts/live/strategy.ts)

const PASSPHRASE: &str = "Test SDF Network ; September 2015";
const USDC: &str = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const DF_VAULT: &str = "CAKIBBXB3I2YEZJJ32BLTMEPIPENHKB3QXT4RB4OT43MBYFJASESD4EH";
const DF_STRATEGY: &str = "CC3HW5R3ENDI3JTUOIGOHQOOQ3C7JZZX3CCQCUTEJL5XZT2FJ7UEHKNX";
const BLEND_POOL: &str = "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW";
const ROUTER: &str = "CDYECDNXO7PYBBGG2Z2XZRBGAPOAAWHQ5VUY4G7KJXTCX4HVNBIPQQVZ";
const FACTORY: &str = "CC42BQY4USY7G6PKDZ23R7H5NSHTKKGLNXFGD4ZVQYFMHCDVAO4Z32WH";
const PAIR: &str = "CBFRCCXY32N2A5ESKOBNK3HPHT342NEKF5TF4ELWNUMCZXTW3ZQBEMZ2";
const XLM: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const REFLECTOR: &str = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const CHAINLINK: &str = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
const SP_REGISTRY: &str = "CCTB76ZU35JBKT3M7WZLUC235MMCTGDTWERQSHYZXGSDZAN7A7RYMQB5";
const SP_FACTORY: &str = "CBM5LRUJMSGG7OULMIAPOOZNZHSHB5TNNVS66V6A7QMBGBI45ASW3EWW";
const SP_ENGINE: &str = "CCZ3Z5Z6XJZOBNH7UJFDZ5AO5AFBWVDCVRK2DDCX7UGH7UGNPQC4G7KA";
const SP_WRAPPER: &str = "CB2LNX2CGNTLZMJXJAVNEFUBN2NV77ZCPDESHSPNG2JWC6PYBLLUGUKA";
/// Our testnet Spectra deployer (developer-controlled).
const SP_ADMIN: &str = "GBSFRI4FZOR7PID45SKN3WTPMY6GBAPS35F3EEYXMRUHSDMQCISNXLJK";
/// The developer-controlled liquidity account of our Soroswap pool: a source of testnet XLM.
const LP: &str = "GDSOTNH7PKN32B62WLYM3RD4IJP3SA366HDQCEQFOOEPLKLDBJMHMR6L";

/// Not the test Env's own seed, or recorded auth nonces would collide with the ones it used.
const SEED: [u8; 32] = [0x5a; 32];
const UNIT: i128 = 10_000_000;
/// `MAX_RULE_POOLS`: what one mandate version may approve.
const MANDATE_POOLS: usize = 4;
const WAD: i128 = 1_000_000_000_000_000_000;

// ------------------------------------------------------------------ testnet limits, read 2026-12-23

const MAX_INSTRUCTIONS: i64 = 400_000_000;
const MAX_MEMORY: i64 = 41_943_040;
const MAX_FOOTPRINT: u32 = 400;

// ------------------------------------------------------------------ the fork

static FETCH: Mutex<()> = Mutex::new(());

thread_local! {
    /// Set by a test once its world is built: an entry not already cached is then absent, not fetched.
    static SEALED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn fork_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fork")
}

fn node(arg: &str) -> std::string::String {
    let out = Command::new("node")
        .arg(fork_dir().join("fetch.mjs"))
        .arg(arg)
        .output()
        .expect("node is needed to read testnet");
    assert!(
        out.status.success(),
        "fetch failed: {}",
        std::string::String::from_utf8_lossy(&out.stderr)
    );
    std::string::String::from_utf8(out.stdout)
        .unwrap()
        .trim()
        .to_owned()
}

fn unhex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn hex(b: &[u8]) -> std::string::String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Cache lines: `ledger <seq> <closeTime> <protocol>` once, then `<key> <data> <modified> <liveUntil>`
/// or `<key> -` for an entry testnet does not have.
struct Source(RefCell<HashMap<std::string::String, std::string::String>>);

fn cache_file() -> std::path::PathBuf {
    let dir = fork_dir().join(".cache");
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("testnet.txt")
}

fn append(line: &str) {
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(cache_file())
        .unwrap();
    // One write, so that tests running side by side cannot interleave lines.
    f.write_all(format!("{line}\n").as_bytes()).unwrap();
}

fn load() -> (
    HashMap<std::string::String, std::string::String>,
    (u32, u64, u32),
) {
    let _lock = FETCH.lock().unwrap_or_else(|e| e.into_inner());
    let mut text = std::fs::read_to_string(cache_file()).unwrap_or_default();
    if text.is_empty() {
        append(&format!("ledger {}", node("ledger")));
        text = std::fs::read_to_string(cache_file()).unwrap();
    }
    let mut map = HashMap::new();
    let mut head = None;
    for line in text.lines() {
        let (key, rest) = line.split_once(' ').unwrap();
        if key == "ledger" {
            let mut n = rest.split(' ').map(|x| x.parse::<u64>().unwrap());
            head = Some((
                n.next().unwrap() as u32,
                n.next().unwrap(),
                n.next().unwrap() as u32,
            ));
        } else {
            map.insert(key.to_owned(), rest.to_owned());
        }
    }
    (map, head.unwrap())
}

impl SnapshotSource for Source {
    fn get(
        &self,
        key: &Rc<LedgerKey>,
    ) -> Result<Option<(Rc<LedgerEntry>, Option<u32>)>, HostError> {
        let id = hex(&key.to_xdr(Limits::none()).unwrap());
        let found = self.0.borrow().get(&id).cloned();
        if found.is_none() && SEALED.get() {
            return Ok(None);
        }
        let value = found.unwrap_or_else(|| {
            let _lock = FETCH.lock().unwrap_or_else(|e| e.into_inner());
            let value = node(&id);
            append(&format!("{id} {value}"));
            self.0.borrow_mut().insert(id.clone(), value.clone());
            value
        });
        if value == "-" {
            return Ok(None);
        }
        let mut parts = value.split(' ');
        let data = LedgerEntryData::from_xdr(unhex(parts.next().unwrap()), Limits::none()).unwrap();
        let entry = LedgerEntry {
            last_modified_ledger_seq: parts.next().unwrap().parse().unwrap(),
            data,
            ext: LedgerEntryExt::V0,
        };
        Ok(Some((Rc::new(entry), parts.next().unwrap().parse().ok())))
    }
}

fn fork() -> Env {
    let (map, (sequence, time, protocol)) = load();
    let base = Env::default().ledger().get();
    let mut network_id = [0u8; 32];
    {
        let e = Env::default();
        e.set_config_no_snapshot();
        let h = e
            .crypto()
            .sha256(&soroban_sdk::Bytes::from_slice(&e, PASSPHRASE.as_bytes()));
        network_id.copy_from_slice(&h.to_array());
    }
    let mut e = Env::from_ledger_snapshot(SnapshotSourceInput {
        source: Rc::new(Source(RefCell::new(map))),
        ledger_info: Some(soroban_sdk::testutils::LedgerInfo {
            protocol_version: protocol.min(base.protocol_version.max(protocol)),
            sequence_number: sequence,
            timestamp: time,
            network_id,
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 17_280,
            min_persistent_entry_ttl: 2_073_600,
            max_entry_ttl: 3_110_400,
        }),
        snapshot: None,
    });
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    // Setting state up is not what is measured.
    e.cost_estimate().disable_resource_limits();
    e.cost_estimate().budget().reset_unlimited();
    e.mock_all_auths_allowing_non_root_auth();
    e
}

trait Quiet {
    fn set_config_no_snapshot(&self);
}
impl Quiet for Env {
    fn set_config_no_snapshot(&self) {
        let mut e = self.clone();
        e.set_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
    }
}

// ------------------------------------------------------------------ the group

fn at(e: &Env, id: &str) -> Address {
    Address::from_str(e, id)
}

fn hash_of(a: &Address) -> BytesN<32> {
    match a.executable() {
        Some(Executable::Wasm(h)) => h,
        other => panic!("{other:?}"),
    }
}

/// The release WASM, which must be the deployed code (contracts/README.md).
fn release(name: &str) -> std::vec::Vec<u8> {
    let dir = std::env::var("SYNC_WASM_DIR").unwrap_or_else(|_| {
        format!(
            "{}/../target/wasm32v1-none/release",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let bytes = std::fs::read(format!("{dir}/{name}.wasm")).unwrap_or_else(|e| {
        panic!("{dir}/{name}.wasm: {e}; run `stellar contract build --locked`")
    });
    let readme =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../README.md")).unwrap();
    let e = Env::default();
    e.set_config_no_snapshot();
    let got = hex(&e
        .crypto()
        .sha256(&soroban_sdk::Bytes::from_slice(&e, &bytes))
        .to_array());
    let row = readme
        .lines()
        .find(|l| l.starts_with(&format!("| {name}.wasm ")))
        .unwrap();
    if std::env::var("ADV_ANY_WASM").is_err() {
        assert!(row.contains(&got), "{name}.wasm is not the released one");
    }
    bytes
}

fn run<T: TryFromVal<Env, Val>>(e: &Env, c: &Address, f: &str, args: Vec<Val>) -> T {
    e.invoke_contract(c, &Symbol::new(e, f), args)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum P {
    Defindex,
    Soroswap,
    /// A Spectra market of its own (0 is the live long one).
    Spectra(u8),
    Blend,
}

impl P {
    fn name(self) -> std::string::String {
        match self {
            P::Defindex => "D".into(),
            P::Soroswap => "R".into(),
            P::Spectra(i) => format!("S{}", i + 1),
            P::Blend => "B".into(),
        }
    }
}

struct G {
    e: Env,
    vault: Address,
    mandate: Address,
    authority: Address,
    group_id: BytesN<32>,
    version: u32,
    members: [Address; 2],
    agent: Address,
    lease: u64,
    /// Venue or pool address and, for a venue, its receipt.
    places: std::vec::Vec<(P, Address, Option<Address>)>,
}

/// Cash deposited. Member 0 holds nearly all, so that its exit needs a sale from any open position.
const BIG: i128 = 39 * UNIT;
const SMALL: i128 = UNIT;

/// What an ENTER puts into each place.
fn size(p: P) -> i128 {
    match p {
        P::Soroswap => 2 * UNIT,
        _ => 3 * UNIT,
    }
}

fn soroswap_args(
    e: &Env,
    vault: &Address,
) -> (Address, Address, Address, sync_venue_soroswap::Config) {
    let feed = |h: &str| BytesN::from_array(e, &unhex(h).try_into().unwrap());
    let pin = |id: &str| {
        let a = at(e, id);
        let h = hash_of(&a);
        (a, h)
    };
    let (router, router_hash) = pin(ROUTER);
    let (factory, factory_hash) = pin(FACTORY);
    let (pair, pair_hash) = pin(PAIR);
    let (reflector, reflector_hash) = pin(REFLECTOR);
    let (chainlink, chainlink_hash) = pin(CHAINLINK);
    (
        vault.clone(),
        at(e, USDC),
        at(e, XLM),
        sync_venue_soroswap::Config {
            router,
            router_hash,
            factory,
            factory_hash,
            pair,
            pair_hash,
            reflector,
            reflector_hash,
            reflector_base: Symbol::new(e, "USDC"),
            reflector_receipt: Symbol::new(e, "XLM"),
            reflector_max_age: 900,
            chainlink,
            chainlink_hash,
            chainlink_base: feed(
                "01a80ff216000332000000000000000000000000000000000000000000000000",
            ),
            chainlink_receipt: feed(
                "017be2f55a000332000000000000000000000000000000000000000000000000",
            ),
            chainlink_max_age: 90_000,
            max_divergence_bps: 200,
            max_slippage_bps: 100,
        },
    )
}

/// Moves our own pool to the price the venue computes, as the live script does before a trade.
fn reprice(e: &Env, venue: &Address) {
    let (usdc, xlm, pair, router) = (at(e, USDC), at(e, XLM), at(e, PAIR), at(e, ROUTER));
    // value of 1000 XLM in USDC atoms
    let value: i128 = run(e, venue, "value", (1_000 * UNIT,).into_val(e));
    let (r0, r1): (i128, i128) = run(e, &pair, "get_reserves", vec![e]);
    let t0: Address = run(e, &pair, "token_0", vec![e]);
    let (ru, rx) = if t0 == usdc { (r0, r1) } else { (r1, r0) };
    let price = value as f64 / (1_000 * UNIT) as f64;
    let k = ru as f64 * rx as f64;
    let (target_u, target_x) = ((k * price).sqrt(), (k / price).sqrt());
    let (token_in, token_out, amount) = if target_u > ru as f64 {
        (usdc.clone(), xlm, (target_u - ru as f64) as i128)
    } else {
        (xlm, usdc.clone(), (target_x - rx as f64) as i128)
    };
    if amount < UNIT / 100 {
        return;
    }
    let trader = Address::generate(e);
    if token_in == usdc {
        StellarAssetClient::new(e, &usdc).mint(&trader, &amount);
    } else {
        TokenClient::new(e, &token_in).transfer(&at(e, LP), &trader, &amount);
    }
    let _: Val = run(
        e,
        &router,
        "swap_exact_tokens_for_tokens",
        (
            amount,
            0i128,
            vec![e, token_in, token_out],
            trader,
            e.ledger().timestamp() + 100,
        )
            .into_val(e),
    );
}

/// A Spectra venue on the live long market, or on a new local market of the same wrapper, with `depth`
/// listed orders on each side. With two, a trade of a few units fills both (the most one call walks).
fn spectra_venue(e: &Env, vault: &Address, market: u8, depth: usize) -> (Address, Address) {
    let (usdc, engine, wrapper) = (at(e, USDC), at(e, SP_ENGINE), at(e, SP_WRAPPER));
    let pt: Address = if market == 0 {
        at(
            e,
            "CDTKOA3LVSRM4Y4UDAFEGGYHVU7HVR6PPK6JCGTKC2T677XMMPRWRF2Y",
        )
    } else {
        run(
            e,
            &at(e, SP_FACTORY),
            "deploy_pt",
            (
                at(e, SP_ADMIN),
                wrapper.clone(),
                30u64 * 86_400 + market as u64,
            )
                .into_val(e),
        )
    };
    let maturity = PtClient::new(e, &pt).maturity();
    let venue_wasm = release("sync_venue_spectra");
    let venue = e.register(
        venue_wasm.as_slice(),
        (
            vault.clone(),
            usdc.clone(),
            pt.clone(),
            sync_venue_spectra::Setup {
                registry: at(e, SP_REGISTRY),
                engine: engine.clone(),
                wrapper: wrapper.clone(),
                receipt_hash: hash_of(&pt),
                engine_hash: hash_of(&engine),
                wrapper_hash: hash_of(&wrapper),
                maturity,
                max_implied_rate: WAD / 10,
                min_order: UNIT,
            },
        ),
    );
    let live = e.ledger().sequence() + 500_000;
    for (i, (amount, rate)) in [(100 * UNIT, WAD * 8 / 100), (UNIT, WAD / 1000)]
        .into_iter()
        .take(depth)
        .enumerate()
    {
        // A seller of PT and a buyer of PT, each funded from fresh USDC.
        for (sell_pt, order_type) in [(true, OrderType::PtForIbt), (false, OrderType::IbtForPt)] {
            let maker = Address::generate(e);
            StellarAssetClient::new(e, &usdc).mint(&maker, &(400 * UNIT));
            let (token, amount) = if sell_pt {
                TokenClient::new(e, &usdc).approve(&maker, &pt, &(200 * UNIT), &live);
                let _: Val = run(
                    e,
                    &pt,
                    "deposit",
                    (maker.clone(), 200 * UNIT, maker.clone(), maker.clone()).into_val(e),
                );
                (pt.clone(), amount)
            } else {
                TokenClient::new(e, &usdc).approve(&maker, &wrapper, &(200 * UNIT), &live);
                let _: Val = run(
                    e,
                    &wrapper,
                    "deposit",
                    (200 * UNIT, maker.clone(), maker.clone(), maker.clone()).into_val(e),
                );
                (wrapper.clone(), amount)
            };
            let have = TokenClient::new(e, &token).balance(&maker);
            assert!(have >= amount, "maker funding {have} {amount}");
            TokenClient::new(e, &token).approve(&maker, &engine, &amount, &live);
            let order = Order {
                salt: 1_000 + i as u64 * 2 + sell_pt as u64 + market as u64 * 100,
                expiry: maturity,
                order_type,
                pt: pt.clone(),
                maker: maker.clone(),
                receiver: maker.clone(),
                making_amount: amount,
                implied_rate: rate,
                maker_token_type: MakerTokenType::Ibt,
                fail_safe_rate: 0,
            };
            let _: Val = run(e, &engine, "register_order", (order.clone(),).into_val(e));
            let _: Val = run(e, &venue, "post_order", (order,).into_val(e));
        }
    }
    (venue, pt)
}

impl G {
    /// A new two-member vault whose mandate approves exactly `approved`, with 40 USDC deposited.
    fn new(approved: &[P], depth: usize) -> G {
        let e = fork();
        let usdc = at(&e, USDC);
        let members = [Address::generate(&e), Address::generate(&e)];
        let agent = Address::generate(&e);
        let (vault, mandate, authority) = (
            Address::generate(&e),
            Address::generate(&e),
            Address::generate(&e),
        );
        let group_id = BytesN::random(&e);
        let founders = vec![&e, members[0].clone(), members[1].clone()];
        e.register_at(
            &mandate,
            release("sync_mandate").as_slice(),
            (
                group_id.clone(),
                vault.clone(),
                authority.clone(),
                usdc.clone(),
                founders.clone(),
            ),
        );
        e.register_at(
            &authority,
            release("sync_authority").as_slice(),
            (mandate.clone(), vault.clone()),
        );
        e.register_at(
            &vault,
            release("sync_group_vault").as_slice(),
            (
                mandate.clone(),
                authority.clone(),
                usdc.clone(),
                100u32,
                UNIT,
            ),
        );

        let mut places = std::vec::Vec::new();
        for p in approved {
            let (address, receipt) = match p {
                P::Defindex => {
                    let (df, strategy, pool) =
                        (at(&e, DF_VAULT), at(&e, DF_STRATEGY), at(&e, BLEND_POOL));
                    let v = e.register(
                        release("sync_venue_defindex").as_slice(),
                        (
                            vault.clone(),
                            usdc.clone(),
                            df.clone(),
                            strategy.clone(),
                            pool.clone(),
                            hash_of(&df),
                            hash_of(&strategy),
                            hash_of(&pool),
                        ),
                    );
                    (v, Some(df))
                }
                P::Soroswap => {
                    let v = e.register(
                        release("sync_venue_soroswap").as_slice(),
                        soroswap_args(&e, &vault),
                    );
                    reprice(&e, &v);
                    (v, Some(at(&e, XLM)))
                }
                P::Spectra(i) => {
                    let (v, pt) = spectra_venue(&e, &vault, *i, depth);
                    (v, Some(pt))
                }
                P::Blend => (at(&e, BLEND_POOL), None),
            };
            places.push((*p, address, receipt));
        }

        let mut g = G {
            e,
            vault,
            mandate,
            authority,
            group_id,
            members,
            agent,
            lease: 0,
            version: 0,
            places,
        };
        let first: std::vec::Vec<P> = approved.iter().take(MANDATE_POOLS).copied().collect();
        g.mandate_for(&first);
        for (who, amount) in [(0, BIG), (1, SMALL)] {
            StellarAssetClient::new(&g.e, &usdc).mint(&g.members[who], &(amount + 100 * UNIT));
            g.try_deposit(who, amount).unwrap();
        }
        g
    }

    /// Every one of `open` is entered, and the mandate in force approves all of `extra`. A mandate
    /// approves at most four pools, so more positions than that take a second version, approved by the
    /// members: positions stay when the mandate changes.
    fn with(open: &[P], extra: &[P], depth: usize) -> G {
        let mut all = open.to_vec();
        all.extend(extra.iter().filter(|p| !open.contains(p)));
        let mut g = G::new(&all, depth);
        let enter = |g: &G, places: &[P]| {
            for p in places.iter().filter(|p| open.contains(p)) {
                g.try_enter(*p, size(*p))
                    .unwrap_or_else(|x| panic!("open {p:?}: {x}"));
            }
        };
        if all.len() <= MANDATE_POOLS {
            enter(&g, &all);
        } else {
            enter(&g, &all[..MANDATE_POOLS]);
            // The rest, filled up with places already open.
            let mut next: std::vec::Vec<P> = all[MANDATE_POOLS..].to_vec();
            for p in extra.iter().chain(all.iter().rev()) {
                if next.len() < MANDATE_POOLS && !next.contains(p) {
                    next.push(*p);
                }
            }
            g.mandate_for(&next);
            enter(&g, &all[MANDATE_POOLS..]);
            // What the agent is to trade must be approved by the version in force.
            if !extra.iter().all(|p| next.contains(p)) {
                g.mandate_for(extra);
            }
        }
        g
    }

    /// Proposes, approves and activates the next mandate version and gives its agent a root lease.
    fn mandate_for(&mut self, approved: &[P]) {
        let e = self.e.clone();
        let now = e.ledger().timestamp();
        let mut sorted: std::vec::Vec<Address> =
            approved.iter().map(|p| self.place(*p).0).collect();
        sorted.sort();
        let mut rules = Vec::new(&e);
        for pool in sorted {
            rules.push_back(PoolRule {
                wasm_hash: hash_of(&pool),
                pool,
                max_exposure_bps: 10_000,
            });
        }
        let mut m = self.members.clone();
        m.sort();
        self.version += 1;
        let params = MandateParams {
            version: self.version,
            group_id: self.group_id.clone(),
            network_id: e.ledger().network_id(),
            vault: self.vault.clone(),
            authority: self.authority.clone(),
            asset: at(&e, USDC),
            members: vec![&e, m[0].clone(), m[1].clone()],
            pools: rules,
            debt: Debt(None),
            min_liquid_bps: 0,
            max_action: 100 * UNIT,
            max_period_spend: 1_000 * UNIT,
            period_secs: 86_400,
            agent_budget: 1_000 * UNIT,
            agent: self.agent.clone(),
            agent_expires_at: now + 86_400 * 10,
            oracle_max_age: 7_200,
            oracle_max_dev_bps: 500,
            approval_deadline: now + 3_600,
            expires_at: now + 86_400 * 20,
            terms_hash: BytesN::random(&e),
        };
        let hash: BytesN<32> = run(
            &e,
            &self.mandate,
            "propose",
            (self.members[0].clone(), params).into_val(&e),
        );
        for who in &self.members {
            let _: Val = run(
                &e,
                &self.mandate,
                "approve",
                (who.clone(), hash.clone()).into_val(&e),
            );
        }
        let _: Val = run(&e, &self.mandate, "activate", (hash,).into_val(&e));
        self.lease = run(
            &e,
            &self.authority,
            "open_root",
            (self.agent.clone(),).into_val(&e),
        );
    }

    fn v(&self) -> GroupVaultClient<'_> {
        GroupVaultClient::new(&self.e, &self.vault)
    }

    fn place(&self, p: P) -> (Address, Option<Address>) {
        let x = self.places.iter().find(|x| x.0 == p).unwrap();
        (x.1.clone(), x.2.clone())
    }

    fn try_deposit(&self, who: usize, amount: i128) -> Result<(), std::string::String> {
        let val = self.v().valuation();
        let quote = NavQuote {
            ledger: val.ledger,
            total_shares: val.total_shares,
            liabilities: val.debt,
        };
        let mandate_hash: BytesN<32> = {
            let a: sync_common::ActiveMandate =
                run(&self.e, &self.mandate, "active", vec![&self.e]);
            a.hash
        };
        let deadline = self.e.ledger().timestamp() + 100;
        flat(self.v().try_deposit(
            &self.members[who],
            &amount,
            &0,
            &BytesN::random(&self.e),
            &mandate_hash,
            &deadline,
            &quote,
        ))
    }

    fn ticket(&self, act: u32, p: P, amount: i128) -> Ticket {
        let a: sync_common::ActiveMandate = run(&self.e, &self.mandate, "active", vec![&self.e]);
        Ticket {
            agent: self.agent.clone(),
            lease: self.lease,
            action: act,
            pool: self.place(p).0,
            asset: at(&self.e, USDC),
            amount,
            min_effect: 0,
            nonce: BytesN::random(&self.e),
            deadline: self.e.ledger().timestamp() + 100,
            mandate_hash: a.hash,
            epoch: a.epoch,
            snapshot_hash: BytesN::random(&self.e),
            plan_hash: BytesN::random(&self.e),
        }
    }

    fn try_execute(&self, t: &Ticket) -> Result<(), std::string::String> {
        flat(self.v().try_execute(t))
    }

    fn try_enter(&self, p: P, amount: i128) -> Result<(), std::string::String> {
        let act = if p == P::Blend {
            action::SUPPLY
        } else {
            action::ENTER
        };
        self.try_execute(&self.ticket(act, p, amount))
    }

    /// The open venue receipts with no minimum.
    fn receipts(&self) -> Vec<ReceiptAmount> {
        let mut r = Vec::new(&self.e);
        for (p, venue, receipt) in &self.places {
            if *p != P::Blend && self.v().venue_position(venue).is_some() {
                r.push_back(ReceiptAmount {
                    receipt: receipt.clone().unwrap(),
                    amount: 0,
                });
            }
        }
        r
    }

    fn request(&self, who: usize, shares: i128) -> u64 {
        let deadline = self.e.ledger().timestamp() + 1_000;
        self.v()
            .request_redeem(&self.members[who], &shares, &0, &deadline)
    }

    /// What an RPC simulation of this call would report now, on testnet's cost parameters. Nothing
    /// is applied.
    fn simulate(&self, contract: &Address, function: &str, args: Vec<Val>) -> Cost {
        let e = &self.e;
        let scval = |v: Val| ScVal::try_from_val(e, &v).unwrap();
        let address = |a: &Address| match scval(a.to_val()) {
            ScVal::Address(a) => a,
            other => panic!("{other:?}"),
        };
        let host_fn = HostFunction::InvokeContract(InvokeContractArgs {
            contract_address: address(contract),
            function_name: function.try_into().unwrap(),
            args: args
                .iter()
                .map(scval)
                .collect::<std::vec::Vec<_>>()
                .try_into()
                .unwrap(),
        });
        let ScAddress::Account(source) = address(&at(e, SP_ADMIN)) else {
            panic!("not an account")
        };
        let source: AccountId = source;

        // The state this Env built, over what testnet holds.
        let mut overlay = HashMap::new();
        for (key, (entry, live)) in e.to_ledger_snapshot().ledger_entries {
            overlay.insert(
                hex(&key.to_xdr(Limits::none()).unwrap()),
                (Rc::new(*entry), live),
            );
        }
        let state = Rc::new(Layered {
            overlay,
            below: Source(RefCell::new(load().0)),
        });
        let call = |limited: bool| {
            let budget = network_budget(&state.below, limited);
            let mut diagnostics = std::vec::Vec::new();
            let out = invoke_host_function_in_recording_mode(
                &budget,
                false,
                &host_fn,
                &source,
                RecordingInvocationAuthMode::recording(false, false),
                e.ledger().get(),
                state.clone(),
                SEED,
                &mut diagnostics,
            );
            (budget, out)
        };
        let (budget, out) = call(false);
        if std::env::var("FORK_TRACE").is_ok() {
            trace(e, &state, &host_fn, &source);
        }
        // Exactly what the RPC would answer.
        let rpc = match call(true).1 {
            Ok(r) => r.invoke_result.err().map(|x| format!("{:?}", x.error)),
            Err(x) => Some(format!("{:?}", x.error)),
        };
        let mut cost = Cost {
            instructions: budget.get_cpu_insns_consumed().unwrap() as i64,
            memory: budget.get_mem_bytes_consumed().unwrap() as i64,
            parse_memory: shadow_used(&budget, "Shadow mem limit:"),
            footprint: 0,
            written: 0,
            write_bytes: 0,
            events: 0,
            result: None,
            rpc,
        };
        match out {
            Ok(r) => {
                cost.instructions = r.resources.instructions as i64;
                cost.footprint = (r.resources.footprint.read_only.len()
                    + r.resources.footprint.read_write.len())
                    as u32;
                cost.written = r.resources.footprint.read_write.len() as u32;
                cost.write_bytes = r.resources.write_bytes;
                cost.events = r.contract_events_and_return_value_size;
                cost.result = r.invoke_result.err().map(|x| format!("{:?}", x.error));
            }
            Err(x) => cost.result = Some(format!("{:?}", x.error)),
        }
        cost
    }
}

/// Prints every contract call of one simulation with the size of the WASM it instantiates: what the memory
/// is spent on. `FORK_TRACE=1`.
fn trace(e: &Env, state: &Rc<Layered>, host_fn: &HostFunction, source: &AccountId) {
    let budget = network_budget(&state.below, false);
    let mut events = std::vec::Vec::new();
    let _ = invoke_host_function_in_recording_mode(
        &budget,
        true,
        host_fn,
        source,
        RecordingInvocationAuthMode::recording(false, false),
        e.ledger().get(),
        state.clone(),
        SEED,
        &mut events,
    );
    for event in events {
        let ContractEventBody::V0(body) = event.event.body;
        let [ScVal::Symbol(kind), ScVal::Bytes(id), ScVal::Symbol(function)] =
            body.topics.as_slice()
        else {
            continue;
        };
        if kind.to_utf8_string_lossy() != "fn_call" {
            continue;
        }
        let id = ContractId(Hash(id.as_slice().try_into().unwrap()));
        let instance = Rc::new(LedgerKey::ContractData(LedgerKeyContractData {
            contract: ScAddress::Contract(id.clone()),
            key: ScVal::LedgerKeyContractInstance,
            durability: ContractDataDurability::Persistent,
        }));
        let code = state.get(&instance).unwrap().and_then(|(entry, _)| {
            let LedgerEntryData::ContractData(d) = &entry.data else {
                return None;
            };
            let ScVal::ContractInstance(i) = &d.val else {
                return None;
            };
            let ContractExecutable::Wasm(hash) = &i.executable else {
                return None;
            };
            let key = Rc::new(LedgerKey::ContractCode(LedgerKeyContractCode {
                hash: hash.clone(),
            }));
            let LedgerEntryData::ContractCode(code) = &state.get(&key).unwrap()?.0.data else {
                return None;
            };
            Some((hex(&hash.0)[..8].to_owned(), code.code.len()))
        });
        println!(
            "CALL|{}|{}|{:?}",
            hex(&id.0 .0)[..8].to_owned(),
            function.to_utf8_string_lossy(),
            code
        );
    }
}

struct Layered {
    overlay: HashMap<std::string::String, (Rc<LedgerEntry>, Option<u32>)>,
    below: Source,
}

impl SnapshotSource for Layered {
    fn get(
        &self,
        key: &Rc<LedgerKey>,
    ) -> Result<Option<(Rc<LedgerEntry>, Option<u32>)>, HostError> {
        match self.overlay.get(&hex(&key.to_xdr(Limits::none()).unwrap())) {
            Some(found) => Ok(Some(found.clone())),
            None => self.below.get(key),
        }
    }
}

fn setting(source: &Source, id: ConfigSettingId) -> ConfigSettingEntry {
    let key = Rc::new(LedgerKey::ConfigSetting(LedgerKeyConfigSetting {
        config_setting_id: id,
    }));
    match source.get(&key).unwrap().unwrap().0.data.clone() {
        LedgerEntryData::ConfigSetting(c) => c,
        other => panic!("{other:?}"),
    }
}

/// The limits an RPC simulation applies (soroban-simulation 30.0.1, `create_budget`): the transaction's
/// own, plus a "shadow" budget for work only the simulator does (parsing each contract's WASM again, which
/// a validator takes from its module cache) of ten times the instructions and twice the memory.
const SHADOW_CPU_FACTOR: u64 = 10;
const SHADOW_MEMORY_FACTOR: u64 = 2;

/// Testnet's cost parameters, with the RPC's limits or with none, so that a call over them is still
/// measured.
fn network_budget(source: &Source, limited: bool) -> Budget {
    let ConfigSettingEntry::ContractCostParamsCpuInstructions(cpu) =
        setting(source, ConfigSettingId::ContractCostParamsCpuInstructions)
    else {
        panic!()
    };
    let ConfigSettingEntry::ContractCostParamsMemoryBytes(mem) =
        setting(source, ConfigSettingId::ContractCostParamsMemoryBytes)
    else {
        panic!()
    };
    let none = u64::MAX / 2;
    let (c, m, sc, sm) = if limited {
        let (c, m) = (MAX_INSTRUCTIONS as u64, MAX_MEMORY as u64);
        (c, m, c * SHADOW_CPU_FACTOR, m * SHADOW_MEMORY_FACTOR)
    } else {
        (none, none, none, none)
    };
    Budget::try_from_configs_with_shadow_limits(c, m, sc, sm, cpu, mem).unwrap()
}

/// What the simulator alone spent. The host only prints it.
fn shadow_used(budget: &Budget, line: &str) -> i64 {
    let all = format!("{budget:?}");
    let found = all.lines().find(|l| l.starts_with(line)).unwrap();
    found.rsplit(' ').next().unwrap().parse().unwrap()
}

fn flat<T, C>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
) -> Result<(), std::string::String> {
    match r {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(_)) => Err("conversion".into()),
        Err(e) => Err(format!("{e:?}")),
    }
}

#[derive(Debug, Clone)]
struct Cost {
    instructions: i64,
    memory: i64,
    /// The simulator's own re-parsing of WASM; not charged on the network.
    parse_memory: i64,
    footprint: u32,
    written: u32,
    write_bytes: u32,
    events: u32,
    /// The call's own error, without limits.
    result: Option<std::string::String>,
    /// What an RPC simulation answers: `None` when it succeeds.
    rpc: Option<std::string::String>,
}

impl Cost {
    /// The limits this call breaks on testnet.
    fn over(&self) -> std::vec::Vec<&'static str> {
        let mut over = std::vec::Vec::new();
        if self.instructions > MAX_INSTRUCTIONS {
            over.push("instructions");
        }
        if self.memory > MAX_MEMORY {
            over.push("memory");
        }
        if self.footprint > MAX_FOOTPRINT {
            over.push("footprint");
        }
        if self.written > 200 {
            over.push("written entries");
        }
        if self.write_bytes > 132_096 {
            over.push("written bytes");
        }
        if self.events > 16_384 {
            over.push("events");
        }
        over
    }
}

// ------------------------------------------------------------------ the operations

#[derive(Clone, Copy, Debug)]
enum Op {
    Deposit,
    /// Into an open place, or opening it.
    Enter(P),
    Exit(P),
    Unwind(P),
    Redeem,
    InKind,
}

/// `small`: trade only what the first listed order covers.
fn measure(open: &[P], op: Op, depth: usize, small: bool) -> Cost {
    let extra: &[P] = match &op {
        Op::Enter(p) | Op::Exit(p) => std::slice::from_ref(p),
        _ => &[],
    };
    let g = G::with(open, extra, depth);
    let claim = BIG;
    // `FORK_MATURED=1`: the same calls once the first Spectra market has matured.
    if std::env::var("FORK_MATURED").is_ok() {
        if let Some((_, _, Some(pt))) = g.places.iter().find(|x| x.0 == S1) {
            let past = PtClient::new(&g.e, pt).maturity() + 60;
            g.e.ledger().set_timestamp(past);
        }
    }
    let e = &g.e;
    match op {
        Op::Deposit => {
            let v = g.v().valuation();
            let quote = NavQuote {
                ledger: v.ledger,
                total_shares: v.total_shares,
                liabilities: v.debt,
            };
            let a: sync_common::ActiveMandate = run(e, &g.mandate, "active", vec![e]);
            let args = (
                g.members[1].clone(),
                UNIT,
                0i128,
                BytesN::<32>::random(e),
                a.hash,
                e.ledger().timestamp() + 100,
                quote,
            )
                .into_val(e);
            g.simulate(&g.vault, "deposit", args)
        }
        Op::Enter(p) | Op::Exit(p) => {
            if p == P::Soroswap {
                reprice(e, &g.place(p).0);
            }
            let (act, amount) = match (&op, p) {
                (Op::Enter(_), P::Blend) => (action::SUPPLY, size(p)),
                (Op::Enter(_), _) if small => (action::ENTER, UNIT / 2),
                (Op::Enter(_), _) => (action::ENTER, size(p)),
                // More than the position is worth: all of it.
                (_, P::Blend) => (action::WITHDRAW, size(p) * 2),
                _ if small => (action::EXIT, UNIT / 2),
                _ => (action::EXIT, size(p) * 2),
            };
            let t = g.ticket(act, p, amount);
            g.simulate(&g.vault, "execute", (t,).into_val(e))
        }
        Op::Unwind(p) => {
            if p == P::Soroswap {
                reprice(e, &g.place(p).0);
            }
            let v = g.v().valuation();
            // A request just over the free cash needs only a small sale.
            let id = g.request(
                0,
                if small {
                    (v.idle + UNIT / 5) * v.total_shares / v.nav
                } else {
                    claim
                },
            );
            let args = (g.members[0].clone(), id, g.place(p).0).into_val(e);
            g.simulate(&g.vault, "unwind_for_exit", args)
        }
        Op::Redeem => {
            let id = g.request(1, SMALL / 2);
            g.simulate(&g.vault, "execute_redeem", (id,).into_val(e))
        }
        Op::InKind => {
            let args = (
                g.members[1].clone(),
                g.v().shares(&g.members[1]),
                0i128,
                g.receipts(),
                Vec::<Address>::new(e),
            )
                .into_val(e);
            g.simulate(&g.vault, "redeem_in_kind", args)
        }
    }
}

fn label(open: &[P]) -> std::string::String {
    if open.is_empty() {
        "none".into()
    } else {
        open.iter()
            .map(|p| p.name())
            .collect::<std::vec::Vec<_>>()
            .join("+")
    }
}

fn row(open: &[P], op: Op, depth: usize) -> Cost {
    row_of(open, op, depth, false)
}

fn row_of(open: &[P], op: Op, depth: usize, small: bool) -> Cost {
    let c = measure(open, op, depth, small);
    let op = match op {
        Op::Deposit => "deposit".into(),
        Op::Enter(p) => format!("enter {}", p.name()),
        Op::Exit(p) => format!("exit {}", p.name()),
        Op::Unwind(p) => format!("unwind {}", p.name()),
        Op::Redeem => "execute_redeem".into(),
        Op::InKind => "redeem_in_kind".into(),
    };
    println!(
        "ROW|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{depth}{}",
        label(open),
        op,
        c.instructions,
        c.memory,
        c.parse_memory,
        c.footprint,
        c.written,
        c.write_bytes,
        c.events,
        c.over().join(","),
        c.result.clone().unwrap_or_default(),
        c.rpc.clone().unwrap_or_default(),
        if small { "small" } else { "" },
    );
    // No set measured here is over a limit of the network itself.
    assert!(c.over().is_empty(), "{:?}", c.over());
    c
}

const D: P = P::Defindex;
const R: P = P::Soroswap;
const S1: P = P::Spectra(0);
const S2: P = P::Spectra(1);
const B: P = P::Blend;

/// The limit the RPC applies to what only it does (see `SHADOW_MEMORY_FACTOR`).
const RPC_PARSE: i64 = MAX_MEMORY * SHADOW_MEMORY_FACTOR as i64;

fn simulates(open: &[P], op: Op, depth: usize) {
    let c = row(open, op, depth);
    assert_eq!(c.rpc, None, "{} {op:?} depth {depth}", label(open));
}

/// Fails in a public RPC simulation, and only there: the call is inside every limit of the network.
fn refused_by_rpc_only(open: &[P], op: Op, depth: usize) {
    let c = row(open, op, depth);
    assert_eq!(c.result, None, "{} {op:?}", label(open));
    assert!(c
        .rpc
        .as_deref()
        .is_some_and(|e| e.contains("ExceededLimit")));
    assert!(c.memory <= MAX_MEMORY && c.parse_memory > RPC_PARSE);
}

/// Every step is one the RPC accepts, and the last state is one in which it refuses the member's sale of
/// the Spectra position: the agent can walk into it with ordinary tooling.
#[test]
fn an_agent_can_open_a_set_whose_spectra_unwind_the_rpc_refuses() {
    simulates(&[], Op::Enter(S1), 1);
    simulates(&[S1], Op::Enter(D), 1);
    simulates(&[S1], Op::Unwind(S1), 1);
    for beside in [D, R, B, S2] {
        refused_by_rpc_only(&[S1, beside], Op::Unwind(S1), 1);
    }
}

/// Anyone can list a second order. From then on the sale of even a lone Spectra position is refused, and
/// so is the agent's sale of all of it; an amount the first order covers still simulates for the agent.
#[test]
fn a_second_listed_order_stops_the_unwind_and_the_full_agent_exit() {
    refused_by_rpc_only(&[S1], Op::Unwind(S1), 2);
    refused_by_rpc_only(&[S1], Op::Exit(S1), 2);
    simulates(&[D, R, S1, S2, B], Op::Exit(S1), 1);
    let c = row_of(&[D, R, S1, S2, B], Op::Exit(S1), 2, true);
    assert_eq!(c.rpc, None);
}

/// What stays open to members at the vault's eight positions: leaving in kind, depositing, being paid
/// from free cash, and selling a position that is not Spectra.
#[test]
fn eight_positions_leave_the_other_exits_open() {
    let open = [D, R, B, S1, S2, P::Spectra(2), P::Spectra(3), P::Spectra(4)];
    for op in [
        Op::InKind,
        Op::Deposit,
        Op::Redeem,
        Op::Unwind(D),
        Op::Unwind(R),
        Op::Unwind(B),
    ] {
        simulates(&open, op, 2);
    }
    refused_by_rpc_only(&open, Op::Unwind(S1), 2);
}

/// The vault's largest set. With DeFindex beside seven Spectra markets the RPC refuses the member's sale
/// of DeFindex too, so no `unwind_for_exit` at all goes through it; depositing, being paid from free cash
/// and leaving in kind still do, as they do with eight Spectra markets.
#[test]
fn seven_spectra_markets_stop_every_unwind_but_not_the_other_exits() {
    let mut mixed = std::vec![D];
    mixed.extend((0..7).map(P::Spectra));
    refused_by_rpc_only(&mixed, Op::Unwind(D), 2);
    refused_by_rpc_only(&mixed, Op::Unwind(S1), 2);
    let spectra: std::vec::Vec<P> = (0..8).map(P::Spectra).collect();
    for open in [&mixed, &spectra] {
        for op in [Op::InKind, Op::Deposit, Op::Redeem] {
            simulates(open, op, 2);
        }
    }
}

/// The simulations recorded live (evidence/P10, `transactionBudget`) give the same answers here.
#[test]
fn live_simulations_are_reproduced() {
    for (open, into, fits) in [
        (&[][..], S1, true),
        (&[D], S1, true),
        (&[D, R], S1, false),
        (&[D], S2, true),
        (&[D, R], S2, false),
        (&[S2], S1, false),
        (&[S1], D, true),
    ] {
        // The live books held one order on each side.
        let c = row(open, Op::Enter(into), 1);
        assert_eq!(
            c.rpc.is_none(),
            fits,
            "{} + {into:?}: {:?}",
            label(open),
            c.rpc
        );
    }
}

/// The operations worth measuring with `open` positions, opening or adding through each of `into`.
fn operations(open: &[P], into: &[P]) -> std::vec::Vec<Op> {
    let mut ops = std::vec![Op::Deposit, Op::Redeem, Op::InKind];
    ops.extend(into.iter().map(|p| Op::Enter(*p)));
    for p in open {
        ops.push(Op::Unwind(*p));
        ops.push(Op::Exit(*p));
    }
    ops
}

/// Every subset of a DeFindex, a Soroswap, two Spectra and a Blend position, in four slices so that they
/// run side by side. Orders are two deep on each side.
fn matrix(slice: usize) {
    let all = [D, R, S1, S2, B];
    for mask in (0..32usize).filter(|m| m % 4 == slice) {
        let open: std::vec::Vec<P> = (0..5)
            .filter(|i| mask >> i & 1 == 1)
            .map(|i| all[i])
            .collect();
        for op in operations(&open, &all) {
            row(&open, op, 2);
        }
    }
}

#[test]
#[ignore = "about twenty minutes: the whole table"]
fn matrix_0() {
    matrix(0);
}
#[test]
#[ignore = "about twenty minutes: the whole table"]
fn matrix_1() {
    matrix(1);
}
#[test]
#[ignore = "about twenty minutes: the whole table"]
fn matrix_2() {
    matrix(2);
}
#[test]
#[ignore = "about twenty minutes: the whole table"]
fn matrix_3() {
    matrix(3);
}

/// Up to the vault's eight positions: more Spectra markets, alone and beside the other three.
#[test]
#[ignore = "several minutes: many markets"]
fn matrix_many_markets() {
    let spectra: std::vec::Vec<P> = (0..8).map(P::Spectra).collect();
    for (base, markets) in [(&[][..], 3..=8), (&[D, R, B], 3..=5)] {
        for n in markets {
            let mut open = base.to_vec();
            open.extend(&spectra[..n]);
            let last = open[open.len() - 1];
            let mut ops = std::vec![
                Op::Deposit,
                Op::Redeem,
                Op::InKind,
                Op::Enter(last),
                Op::Unwind(S1),
                Op::Exit(S1),
            ];
            if !base.is_empty() {
                ops.extend([Op::Unwind(D), Op::Unwind(R), Op::Unwind(B), Op::Exit(D)]);
            }
            for op in ops {
                row(&open, op, 2);
            }
        }
    }
}

/// `Error(Contract, #507)` on a Soroswap ENTER is the router's `RouterInsufficientOutputAmount`: the pool
/// would pay less than the oracle floor the venue passes it. A price bound, not a resource limit: the pool
/// is away from the oracles, or the trade is large for the pool (0.3% fee plus its own impact, against
/// 1% of slippage allowed).
#[test]
fn soroswap_507_is_the_oracle_floor() {
    let g = G::new(&[D, R, S1], 1);
    let e = &g.e;
    let (venue, _) = g.place(R);
    let (usdc, pair, router) = (at(e, USDC), at(e, PAIR), at(e, ROUTER));
    let (r0, r1): (i128, i128) = run(e, &pair, "get_reserves", vec![e]);
    let t0: Address = run(e, &pair, "token_0", vec![e]);
    let reserve_usdc = if t0 == usdc { r0 } else { r1 };
    println!("pool USDC reserve after repricing: {reserve_usdc}");

    let enter = |amount: i128| g.try_enter(R, amount);
    // A trade of 2% of the pool moves its own price past the floor.
    let large = enter(reserve_usdc / 50);
    assert!(format!("{large:?}").contains("#507"), "{large:?}");

    // Someone buys XLM with 1% of the pool: the same 2 USDC now gets less than the floor.
    let trader = Address::generate(e);
    let amount = reserve_usdc / 100;
    StellarAssetClient::new(e, &usdc).mint(&trader, &amount);
    let _: Val = run(
        e,
        &router,
        "swap_exact_tokens_for_tokens",
        (
            amount,
            0i128,
            vec![e, usdc.clone(), at(e, XLM)],
            trader,
            e.ledger().timestamp() + 100,
        )
            .into_val(e),
    );
    let moved = enter(2 * UNIT);
    assert!(format!("{moved:?}").contains("#507"), "{moved:?}");

    // Back at the oracle price the same call fills.
    reprice(e, &venue);
    assert_eq!(enter(2 * UNIT), Ok(()));
}

/// The calls behind a few operations. Run with `FORK_TRACE=1`.
#[test]
#[ignore = "diagnostic output"]
fn call_trace() {
    for (open, op) in [
        (&[][..], Op::Enter(S1)),
        (&[D], Op::Redeem),
        (&[R], Op::Redeem),
        (&[S1], Op::Redeem),
        (&[B], Op::Redeem),
        (&[D, R, S1], Op::Unwind(S1)),
        (&[D, R, S1], Op::InKind),
    ] {
        row(open, op, 2);
    }
}

/// The Spectra calls again with one listed order on each side, and with two listed but an amount that the
/// first covers.
fn spectra_books(slice: usize) {
    let all = [D, R, S1, S2, B];
    for mask in (0..32usize).filter(|m| m % 4 == slice) {
        let open: std::vec::Vec<P> = (0..5)
            .filter(|i| mask >> i & 1 == 1)
            .map(|i| all[i])
            .collect();
        row(&open, Op::Enter(S1), 1);
        row_of(&open, Op::Enter(S1), 2, true);
        if open.contains(&S1) {
            for op in [Op::Exit(S1), Op::Unwind(S1)] {
                row(&open, op, 1);
                row_of(&open, op, 2, true);
            }
        }
    }
}

#[test]
#[ignore = "about ten minutes"]
fn matrix_books_0() {
    spectra_books(0);
}
#[test]
#[ignore = "about ten minutes"]
fn matrix_books_1() {
    spectra_books(1);
}
#[test]
#[ignore = "about ten minutes"]
fn matrix_books_2() {
    spectra_books(2);
}
#[test]
#[ignore = "about ten minutes"]
fn matrix_books_3() {
    spectra_books(3);
}

/// The exits of the very large sets, after the mandate change that they need.
#[test]
#[ignore = "diagnostic output"]
fn matrix_recheck() {
    let spectra: std::vec::Vec<P> = (0..8).map(P::Spectra).collect();
    row(&spectra, Op::Exit(S1), 2);
    let mut mixed = std::vec![D, R, B];
    mixed.extend(&spectra[..5]);
    row(&mixed, Op::Exit(S1), 2);
    row(&mixed, Op::Exit(D), 2);
    row(&[B], Op::Unwind(B), 2);
    row(&[D, R], Op::Enter(P::Spectra(0)), 1);
    row(&[D, S1], Op::Unwind(S1), 2);
    row(&[D, S1, S2, B], Op::Unwind(S1), 2);
    for (other, spectra) in [(D, 5), (D, 6), (D, 7), (R, 5), (R, 6), (R, 7)] {
        let mut open = std::vec![other];
        open.extend((0..spectra).map(P::Spectra));
        row(&open, Op::Unwind(other), 2);
    }
}
