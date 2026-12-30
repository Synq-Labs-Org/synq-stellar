//! contracts/asset-swap against the deployed Aquarius XLM/USDC pool.
//!
//! LOCAL_UPSTREAM: the pool's ledger entries (its real code, its code owner, its configuration, ticks and
//! reserves) and both asset contracts are read from testnet on first use and cached in `tests/fork/.cache`;
//! the swap contract is the release WASM; everything runs in the local host. Nothing is sent. The member,
//! the fee recipient and their balances exist only here. Only the set-up mocks authorisation broadly: each
//! swap under test is authorised by the member's explicit tree alone, so the contract's own permission to
//! the pool is checked by the host against the real pool's calls.
//!
//! Build the release WASM (`stellar contract build --package sync-asset-swap`), then
//! `cargo test -p sync-tests --features fork --test upstream_asset_swap -- --nocapture`.
//! Delete the cache to read current testnet state.

use std::{cell::RefCell, collections::HashMap, process::Command, rc::Rc};

use soroban_sdk::testutils::{
    Address as _, EnvTestConfig, HostError, LedgerInfo, MockAuth, MockAuthInvoke, SnapshotSource,
    SnapshotSourceInput,
};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::{
    LedgerEntry, LedgerEntryData, LedgerEntryExt, LedgerKey, Limits, ReadXdr, WriteXdr,
};
use soroban_sdk::{map, vec, Address, Bytes, BytesN, Env, Executable, IntoVal, Symbol, Val};
use sync_asset_swap::{AssetSwapClient, Error};

const PASSPHRASE: &str = "Test SDF Network ; September 2015";
/// plugins/aquarius/src/pins.ts
const POOL: &str = "CAQ2BULFOKLF6676LGFYRZ6RQK2QCCHZOW5K7UJEXZOJ5RGECDUAITGL";
const POOL_CODE: &str = "9d0df191ce4e20e511aeec7e9d64f7570ae0220f39db1158857b7de7689173ff";
const USDC: &str = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM: &str = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
/// Our developer-controlled testnet liquidity account: the local source of XLM.
const XLM_SOURCE: &str = "GDSOTNH7PKN32B62WLYM3RD4IJP3SA366HDQCEQFOOEPLKLDBJMHMR6L";
const UNIT: i128 = 10_000_000;

fn node(arg: &str) -> std::string::String {
    let out = Command::new("node")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/fork/fetch.mjs"))
        .arg(arg)
        .output()
        .expect("node is needed to read testnet");
    assert!(out.status.success(), "fetch failed");
    std::string::String::from_utf8(out.stdout)
        .unwrap()
        .trim()
        .to_owned()
}

fn hex(b: &[u8]) -> std::string::String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn cache() -> std::path::PathBuf {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fork/.cache");
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("asset-swap.txt")
}

/// Cache lines: `ledger <seq> <closeTime> <protocol>`, then `<key> <data> <modified> <liveUntil>` or
/// `<key> -`.
struct Source(RefCell<HashMap<std::string::String, std::string::String>>);

impl Source {
    fn save(&self) {
        let mut lines: std::vec::Vec<_> = self
            .0
            .borrow()
            .iter()
            .map(|(k, v)| format!("{k} {v}\n"))
            .collect();
        lines.sort();
        std::fs::write(cache(), lines.concat()).unwrap();
    }
}

impl SnapshotSource for Source {
    fn get(
        &self,
        key: &Rc<LedgerKey>,
    ) -> Result<Option<(Rc<LedgerEntry>, Option<u32>)>, HostError> {
        let id = hex(&key.to_xdr(Limits::none()).unwrap());
        let found = self.0.borrow().get(&id).cloned();
        let value = found.unwrap_or_else(|| {
            let value = node(&id);
            self.0.borrow_mut().insert(id.clone(), value.clone());
            self.save();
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
    let mut map: HashMap<std::string::String, std::string::String> =
        std::fs::read_to_string(cache())
            .unwrap_or_default()
            .lines()
            .map(|l| l.split_once(' ').unwrap())
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
    let head = map
        .entry("ledger".into())
        .or_insert_with(|| node("ledger"))
        .clone();
    let mut n = head.split(' ').map(|x| x.parse::<u64>().unwrap());
    let (sequence, time, protocol) = (n.next().unwrap(), n.next().unwrap(), n.next().unwrap());
    let network_id = {
        let mut e = Env::default();
        e.set_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        e.crypto()
            .sha256(&Bytes::from_slice(&e, PASSPHRASE.as_bytes()))
            .to_array()
    };
    let source = Source(RefCell::new(map));
    source.save();
    let mut env = Env::from_ledger_snapshot(SnapshotSourceInput {
        source: Rc::new(source),
        ledger_info: Some(LedgerInfo {
            protocol_version: protocol as u32,
            sequence_number: sequence as u32,
            timestamp: time,
            network_id,
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 720,
            min_persistent_entry_ttl: 120_960,
            max_entry_ttl: 3_110_400,
        }),
        snapshot: None,
    });
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.cost_estimate().disable_resource_limits();
    env
}

struct W {
    env: Env,
    swap: Address,
    pool: Address,
    tokens: [Address; 2],
    fee_to: Address,
    member: Address,
}

impl W {
    fn new() -> Self {
        let env = fork();
        let at = |id: &str| Address::from_str(&env, id);
        let pool = at(POOL);
        let tokens = [at(USDC), at(XLM)];
        let code = BytesN::from_array(&env, &unhex(POOL_CODE).try_into().unwrap());
        assert_eq!(pool.executable(), Some(Executable::Wasm(code.clone())));
        let fee_to = Address::generate(&env);
        let member = Address::generate(&env);
        let path = std::env::var("SWAP_WASM").unwrap_or_else(|_| {
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../target/wasm32v1-none/release/sync_asset_swap.wasm"
            )
            .into()
        });
        let wasm = std::fs::read(path).expect("build the release WASM first");
        let caps = map![
            &env,
            (tokens[0].clone(), UNIT),
            (tokens[1].clone(), 5 * UNIT)
        ];
        let swap = env.register(
            wasm.as_slice(),
            (
                pool.clone(),
                tokens[0].clone(),
                tokens[1].clone(),
                code,
                fee_to.clone(),
                caps,
            ),
        );
        env.mock_all_auths();
        StellarAssetClient::new(&env, &tokens[0]).mint(&member, &(10 * UNIT));
        TokenClient::new(&env, &tokens[1]).transfer(&at(XLM_SOURCE), &member, &(100 * UNIT));
        env.set_auths(&[]);
        W {
            env,
            swap,
            pool,
            tokens,
            fee_to,
            member,
        }
    }

    fn bal(&self, t: usize, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.tokens[t]).balance(who)
    }

    fn books(&self) -> [i128; 8] {
        let who = [&self.member, &self.swap, &self.pool, &self.fee_to];
        std::array::from_fn(|i| self.bal(i % 2, who[i / 2]))
    }

    fn estimate(&self, from: u32, amount: i128) -> i128 {
        let args: soroban_sdk::Vec<Val> = vec![
            &self.env,
            from.into_val(&self.env),
            (1 - from).into_val(&self.env),
            (amount as u128).into_val(&self.env),
        ];
        self.env
            .invoke_contract::<u128>(&self.pool, &Symbol::new(&self.env, "estimate_swap"), args)
            as i128
    }

    /// One swap of `exact_in` of token `from` for the member, fee in the input token.
    fn go(
        &self,
        id: u8,
        from: u32,
        exact_in: i128,
        min_out: i128,
        max_out: i128,
    ) -> Result<i128, soroban_sdk::Error> {
        let e = &self.env;
        let request = BytesN::from_array(e, &[id; 32]);
        let expiry = e.ledger().timestamp() + 60;
        let fee = UNIT / 100;
        let token = &self.tokens[from as usize];
        let take = |to: &Address, amount: i128| MockAuthInvoke {
            contract: token,
            fn_name: "transfer",
            args: (&self.member, to, amount).into_val(e),
            sub_invokes: &[],
        };
        let sub = [take(&self.swap, exact_in), take(&self.fee_to, fee)];
        e.mock_auths(&[MockAuth {
            address: &self.member,
            invoke: &MockAuthInvoke {
                contract: &self.swap,
                fn_name: "swap",
                args: (
                    &self.member,
                    &self.member,
                    &request,
                    from,
                    1 - from,
                    exact_in,
                    min_out,
                    max_out,
                    expiry,
                    from,
                    fee,
                )
                    .into_val(e),
                sub_invokes: &sub,
            },
        }]);
        match AssetSwapClient::new(e, &self.swap).try_swap(
            &self.member,
            &self.member,
            &request,
            &from,
            &(1 - from),
            &exact_in,
            &min_out,
            &max_out,
            &expiry,
            &from,
            &fee,
        ) {
            Ok(Ok(out)) => Ok(out),
            Err(Ok(error)) => Err(error),
            other => panic!("{other:?}"),
        }
    }
}

#[test]
fn swaps_both_ways_through_the_deployed_pool() {
    let w = W::new();
    // Tokens sent to the contract earlier stay where they are.
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.tokens[0]).mint(&w.swap, &7);
    TokenClient::new(&w.env, &w.tokens[1]).transfer(
        &Address::from_str(&w.env, XLM_SOURCE),
        &w.swap,
        &11,
    );
    w.env.set_auths(&[]);

    for (id, from, amount) in [(1, 1, 10 * UNIT), (2, 0, UNIT)] {
        let out = 1 - from as usize;
        let expected = w.estimate(from, amount);
        assert!(expected > 0);
        let before = w.books();
        assert_eq!(w.go(id, from, amount, expected, expected), Ok(expected));
        let resources = w.env.cost_estimate().resources();
        let cost = w.env.cost_estimate().fee();
        println!("{amount} of token {from} -> {expected}\n{resources:#?}\n{cost:#?}");
        assert!(resources.instructions < 400_000_000);
        let after = w.books();
        let delta: std::vec::Vec<i128> = (0..8).map(|i| after[i] - before[i]).collect();
        let f = from as usize;
        let mut want = [0i128; 8];
        want[f] = -amount - UNIT / 100; // member, input and fee
        want[out] = expected; // member, output
        want[4 + f] = amount; // pool
        want[4 + out] = -expected;
        want[6 + f] = UNIT / 100; // fee recipient
        assert_eq!(delta, want);
        assert_eq!((w.bal(0, &w.swap), w.bal(1, &w.swap)), (7, 11));
    }
}

#[test]
fn bounds_hold_against_the_deployed_pool() {
    let w = W::new();
    let expected = w.estimate(1, 10 * UNIT);
    let before = w.books();
    let code = |e: Error| Err(soroban_sdk::Error::from(e));
    // The real pool enforces the minimum itself, so the refusal is its own.
    assert_eq!(
        w.go(1, 1, 10 * UNIT, expected + 1, expected + 2),
        code(Error::PoolCallFailed)
    );
    assert_eq!(
        w.go(1, 1, 10 * UNIT, 1, expected - 1),
        code(Error::AboveMaxOutput)
    );
    assert_eq!(w.books(), before);
    // The request is still unused.
    assert_eq!(w.go(1, 1, 10 * UNIT, expected, expected), Ok(expected));
    assert_eq!(w.go(1, 1, 10 * UNIT, 1, expected), code(Error::Used));
}
