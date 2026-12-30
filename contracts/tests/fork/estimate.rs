//! Footprint and resources of one signed call, run in the local host against current testnet ledger entries. For a
//! call the public RPC refuses to simulate (docs/architecture/VENUES.md, "Transaction budget"). Read-only: nothing is
//! signed or sent. `scripts/live/resources.ts` checks the answer against the network limits and builds the transaction.
//!
//! stdin:  {"rpc", "networkId" (hex), "source" (G... public key as ScAddress XDR, base64),
//!          "hostFunction" (XDR base64), "auth" [signed SorobanAuthorizationEntry XDR base64]}
//! stdout: {"ledger", "error" | null, "instructions", "memoryBytes", "diskReadBytes", "writeBytes", "eventBytes",
//!          "readOnly" [LedgerKey XDR base64], "readWrite" [...], "restored"}
//!
//! Auth is ENFORCED with the given entries, so account contracts' `__check_auth` runs and is counted.

use std::{cell::RefCell, collections::HashMap, io::Read as _, process::Command, rc::Rc};

use soroban_env_host::{
    budget::Budget,
    e2e_invoke::{invoke_host_function_in_recording_mode, RecordingInvocationAuthMode},
    storage::SnapshotSource,
    xdr::{
        ConfigSettingEntry, ConfigSettingId, HostFunction, LedgerEntry, LedgerEntryData,
        LedgerEntryExt, LedgerKey, LedgerKeyConfigSetting, Limits, ReadXdr, ScAddress,
        SorobanAuthorizationEntry, WriteXdr,
    },
    HostError, LedgerInfo,
};

type Entry = Option<(Rc<LedgerEntry>, Option<u32>)>;

/// Read once per run, never cached on disk: the estimate is of the state as it is now.
struct Source {
    rpc: String,
    seen: RefCell<HashMap<Vec<u8>, Entry>>,
}

fn node(rpc: &str, arg: &str) -> String {
    let out = Command::new("node")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/fork/fetch.mjs"))
        .arg(arg)
        .env("FORK_RPC_URL", rpc)
        .output()
        .expect("node is needed to read testnet");
    assert!(
        out.status.success(),
        "fetch failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

impl SnapshotSource for Source {
    fn get(&self, key: &Rc<LedgerKey>) -> Result<Entry, HostError> {
        let id = key.to_xdr(Limits::none()).unwrap();
        if let Some(found) = self.seen.borrow().get(&id) {
            return Ok(found.clone());
        }
        let hex: String = id.iter().map(|x| format!("{x:02x}")).collect();
        let value = node(&self.rpc, &hex);
        let entry = (value != "-").then(|| {
            let mut parts = value.split(' ');
            let data =
                LedgerEntryData::from_xdr(unhex(parts.next().unwrap()), Limits::none()).unwrap();
            let entry = LedgerEntry {
                last_modified_ledger_seq: parts.next().unwrap().parse().unwrap(),
                data,
                ext: LedgerEntryExt::V0,
            };
            (Rc::new(entry), parts.next().unwrap().parse().ok())
        });
        self.seen.borrow_mut().insert(id, entry.clone());
        Ok(entry)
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

/// No limit here: the figures are reported and the caller refuses what is over the network's.
fn budget(source: &Source) -> Budget {
    let ConfigSettingEntry::ContractCostParamsCpuInstructions(cpu) =
        setting(source, ConfigSettingId::ContractCostParamsCpuInstructions)
    else {
        panic!("cpu cost parameters")
    };
    let ConfigSettingEntry::ContractCostParamsMemoryBytes(mem) =
        setting(source, ConfigSettingId::ContractCostParamsMemoryBytes)
    else {
        panic!("memory cost parameters")
    };
    let none = u64::MAX / 2;
    Budget::try_from_configs_with_shadow_limits(none, none, none, none, cpu, mem).unwrap()
}

fn main() {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).unwrap();
    let input: serde_json::Value = serde_json::from_str(&text).unwrap();
    let field = |name: &str| input[name].as_str().expect(name).to_owned();
    let host_fn = HostFunction::from_xdr_base64(field("hostFunction"), Limits::none()).unwrap();
    let ScAddress::Account(account) =
        ScAddress::from_xdr_base64(field("source"), Limits::none()).unwrap()
    else {
        panic!("source is not an account")
    };
    let auth: Vec<SorobanAuthorizationEntry> = input["auth"]
        .as_array()
        .expect("auth")
        .iter()
        .map(|x| {
            SorobanAuthorizationEntry::from_xdr_base64(x.as_str().unwrap(), Limits::none()).unwrap()
        })
        .collect();

    let source = Rc::new(Source {
        rpc: field("rpc"),
        seen: Default::default(),
    });
    let head = node(&source.rpc, "ledger");
    let mut head = head.split(' ').map(|x| x.parse::<u64>().unwrap());
    let (sequence, time, protocol) = (
        head.next().unwrap() as u32,
        head.next().unwrap(),
        head.next().unwrap() as u32,
    );
    let ConfigSettingEntry::StateArchival(ttl) = setting(&source, ConfigSettingId::StateArchival)
    else {
        panic!("state archival settings")
    };
    let ledger = LedgerInfo {
        protocol_version: protocol,
        sequence_number: sequence + 1,
        timestamp: time + 5,
        network_id: unhex(&field("networkId")).try_into().unwrap(),
        base_reserve: 5_000_000,
        min_temp_entry_ttl: ttl.min_temporary_ttl,
        min_persistent_entry_ttl: ttl.min_persistent_ttl,
        max_entry_ttl: ttl.max_entry_ttl,
    };
    let budget = budget(&source);
    let mut diagnostics = Vec::new();
    let out = invoke_host_function_in_recording_mode(
        &budget,
        false,
        &host_fn,
        &account,
        RecordingInvocationAuthMode::Enforcing(auth),
        ledger,
        source.clone(),
        [0x5a; 32],
        &mut diagnostics,
    );
    let answer = match out {
        Err(x) => serde_json::json!({ "ledger": sequence, "error": format!("{:?}", x.error) }),
        Ok(r) => {
            let keys = |k: &[LedgerKey]| -> Vec<String> {
                k.iter()
                    .map(|k| k.to_xdr_base64(Limits::none()).unwrap())
                    .collect()
            };
            serde_json::json!({
                "ledger": sequence,
                "error": r.invoke_result.err().map(|x| format!("{:?}", x.error)),
                "instructions": r.resources.instructions,
                "memoryBytes": budget.get_mem_bytes_consumed().unwrap(),
                "diskReadBytes": r.resources.disk_read_bytes,
                "writeBytes": r.resources.write_bytes,
                "eventBytes": r.contract_events_and_return_value_size,
                "readOnly": keys(r.resources.footprint.read_only.as_slice()),
                "readWrite": keys(r.resources.footprint.read_write.as_slice()),
                "restored": r.restored_rw_entry_indices.len(),
            })
        }
    };
    println!("{answer}");
}
