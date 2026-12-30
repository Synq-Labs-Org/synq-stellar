//! A local fork of testnet for the funding tests: every ledger entry the host asks for is read once from testnet
//! (`contracts/tests/fork/fetch.mjs`, read only) and kept in the file named by `SYNC_CCTP_CACHE`. Circle's three
//! Stellar CCTP contracts and the USDC asset contract are therefore the deployed ones, at their testnet IDs, with
//! their testnet state. Their code is checked against the hashes below and is not kept in the repository.

use std::{cell::RefCell, collections::HashMap, io::Write as _, process::Command, rc::Rc};

use soroban_sdk::{
    testutils::{EnvTestConfig, HostError, LedgerInfo, SnapshotSource, SnapshotSourceInput},
    vec,
    xdr::{
        Hash, LedgerEntry, LedgerEntryData, LedgerEntryExt, LedgerKey, LedgerKeyContractCode,
        Limits, ReadXdr, WriteXdr,
    },
    Address, Bytes, BytesN, Env, Executable, IntoVal, Symbol,
};

pub const USDC: &str = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PASSPHRASE: &str = "Test SDF Network ; September 2015";
const TRANSMITTER: &str = "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY";
/// (name, contract ID, SHA-256 of its code): the pins of `plugins/cctp/src/config.ts`.
const CONTRACTS: [(&str, &str, &str); 3] = [
    (
        "forwarder",
        "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
        "caa4d100b5d102c07db3ff08d4c53f1f89562e8bbbf45e8bab593b1d99c1dec5",
    ),
    (
        "tokenMessengerMinter",
        "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
        "a04c09f4bf064cfafb7e4e931752de15a216af1d59373bdd9d53908e7d29a9fe",
    ),
    (
        "messageTransmitter",
        TRANSMITTER,
        "8927f7389410044b35b1d3d0d7d42ea4ed0677dea18cb1bd89be4a980566c614",
    ),
];

pub struct Pins {
    /// The testnet ledger the fork was taken at.
    pub ledger: u32,
    /// `name=sha256` of the code read back.
    pub wasm: std::vec::Vec<std::string::String>,
}

fn node(arg: &str) -> std::string::String {
    let out = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../contracts/tests/fork/fetch.mjs"
        ))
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

fn hex(b: &[u8]) -> std::string::String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

/// Cache lines: `ledger <seq> <closeTime> <protocol>` once, then `<key> <data> <modified> <liveUntil>` or `<key> -`.
struct Source {
    file: std::string::String,
    seen: RefCell<HashMap<std::string::String, std::string::String>>,
}

impl Source {
    fn append(&self, line: &str) {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)
            .unwrap();
        f.write_all(format!("{line}\n").as_bytes()).unwrap();
    }
}

impl SnapshotSource for Source {
    fn get(
        &self,
        key: &Rc<LedgerKey>,
    ) -> Result<Option<(Rc<LedgerEntry>, Option<u32>)>, HostError> {
        let id = hex(&key.to_xdr(Limits::none()).unwrap());
        let found = self.seen.borrow().get(&id).cloned();
        let value = found.unwrap_or_else(|| {
            let value = node(&id);
            self.append(&format!("{id} {value}"));
            self.seen.borrow_mut().insert(id.clone(), value.clone());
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

pub fn fork() -> (Env, Pins) {
    let file = std::env::var("SYNC_CCTP_CACHE").expect("SYNC_CCTP_CACHE names the snapshot file");
    let mut source = Source {
        file,
        seen: Default::default(),
    };
    let mut text = std::fs::read_to_string(&source.file).unwrap_or_default();
    if text.is_empty() {
        source.append(&format!("ledger {}", node("ledger")));
        text = std::fs::read_to_string(&source.file).unwrap();
    }
    let mut head = None;
    for line in text.lines() {
        let (key, rest) = line.split_once(' ').unwrap();
        if key == "ledger" {
            let n: std::vec::Vec<u64> = rest.split(' ').map(|x| x.parse().unwrap()).collect();
            head = Some((n[0] as u32, n[1], n[2] as u32));
        } else {
            source
                .seen
                .get_mut()
                .insert(key.to_owned(), rest.to_owned());
        }
    }
    let (sequence, time, protocol) = head.expect("no ledger line in the cache");
    let network_id = {
        let e = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        e.crypto()
            .sha256(&Bytes::from_slice(&e, PASSPHRASE.as_bytes()))
            .to_array()
    };
    let source = Rc::new(source);
    let mut env = Env::from_ledger_snapshot(SnapshotSourceInput {
        source: source.clone(),
        ledger_info: Some(LedgerInfo {
            protocol_version: protocol,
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
    env.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    assert_eq!(env.ledger().sequence(), sequence);

    let mut wasm = std::vec::Vec::new();
    for (name, id, pinned) in CONTRACTS {
        let Some(Executable::Wasm(hash)) = Address::from_str(&env, id).executable() else {
            panic!("{name} is not a WASM contract");
        };
        assert_eq!(
            hex(&hash.to_array()),
            pinned,
            "{name} runs other code than the pin"
        );
        let key = Rc::new(LedgerKey::ContractCode(LedgerKeyContractCode {
            hash: Hash(hash.to_array()),
        }));
        let entry = source.get(&key).unwrap().expect("contract code").0;
        let LedgerEntryData::ContractCode(code) = &entry.data else {
            panic!("not code")
        };
        let read = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, code.code.as_slice()));
        assert_eq!(
            hex(&read.to_array()),
            pinned,
            "{name} code does not hash to the pin"
        );
        wasm.push(format!("{name}={pinned}"));
    }
    (
        env,
        Pins {
            ledger: sequence,
            wasm,
        },
    )
}

/// Enables `key`, lowers the threshold to one and disables every attester testnet has, through the transmitter's
/// own functions. Answers `ok <old attesters> <old threshold>`.
pub fn replace_attesters(env: &Env, key: &str) -> std::string::String {
    let transmitter = Address::from_str(env, TRANSMITTER);
    let call = |f: &str, args| {
        env.invoke_contract::<soroban_sdk::Val>(&transmitter, &Symbol::new(env, f), args)
    };
    let number = |f: &str| -> u32 {
        env.invoke_contract::<Option<u32>>(&transmitter, &Symbol::new(env, f), vec![env])
            .unwrap()
    };
    let threshold = number("get_signature_threshold");
    let count: u32 = env.invoke_contract(
        &transmitter,
        &Symbol::new(env, "get_num_enabled_attesters"),
        vec![env],
    );
    let old: std::vec::Vec<BytesN<20>> = (0..count)
        .map(|i| {
            env.invoke_contract(
                &transmitter,
                &Symbol::new(env, "get_enabled_attester"),
                vec![env, i.into_val(env)],
            )
        })
        .collect();
    let new = BytesN::<20>::from_array(env, &unhex(key).try_into().unwrap());
    call("enable_attester", vec![env, new.to_val()]);
    call("set_signature_threshold", vec![env, 1u32.into_val(env)]);
    for a in &old {
        call("disable_attester", vec![env, a.to_val()]);
    }
    let now: u32 = env.invoke_contract(
        &transmitter,
        &Symbol::new(env, "get_num_enabled_attesters"),
        vec![env],
    );
    assert_eq!(now, 1);
    let old: std::vec::Vec<_> = old.iter().map(|a| hex(&a.to_array())).collect();
    format!("ok {} {threshold}", old.join(","))
}
