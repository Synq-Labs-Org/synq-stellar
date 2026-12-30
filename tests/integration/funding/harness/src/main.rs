//! Line protocol over stdin/stdout. Auth is mocked (`mock_all_auths`) except for `open`, which runs a call with no
//! authorization at all, as a relayer sends it.
//!
//! `<wasm dir>`: the CCTP mint is a plain asset mint, Circle's contracts are not in the host.
//! `<wasm dir> circle`: the host forks testnet (`circle.rs`), so Circle's deployed CCTP contracts and USDC are in it.
mod circle;

use std::io::{BufRead, Write};

use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger as _},
    token::StellarAssetClient,
    xdr::{LedgerEntryData, Limits, ReadXdr, ScVal, WriteXdr},
    Address, BytesN, Env, IntoVal, String as SString, Symbol, TryFromVal, Val, Vec as SVec,
};
use sync_common::{Debt, MandateParams};

struct World {
    env: Env,
    vault: Address,
    mandate: Address,
    asset: Address,
    member: Address,
    recovery: Address,
    mandate_hash: BytesN<32>,
    receiver_wasm: Vec<u8>,
    /// Set when the host forks testnet: what the loaded Circle code is.
    circle: Option<circle::Pins>,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn b32(env: &Env, text: &str) -> BytesN<32> {
    let mut out = [0u8; 32];
    for (i, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).unwrap();
    }
    BytesN::from_array(env, &out)
}

fn addr(env: &Env, text: &str) -> Address {
    Address::from_str(env, text)
}

fn name(a: &Address) -> String {
    let s: SString = a.to_string();
    let mut buf = vec![0u8; s.len() as usize];
    s.copy_into_slice(&mut buf);
    String::from_utf8(buf).unwrap()
}

fn b64(v: &impl WriteXdr) -> String {
    v.to_xdr_base64(Limits::none()).unwrap()
}

fn init(dir: &str, fork: bool) -> World {
    let (env, circle) = if fork {
        let (env, pins) = circle::fork();
        (env, Some(pins))
    } else {
        let env = Env::default();
        env.ledger().with_mut(|l| {
            l.timestamp = 1_000_000;
            l.sequence_number = 1000;
        });
        (env, None)
    };
    env.mock_all_auths();
    let wasm = |n: &str| {
        std::fs::read(format!("{dir}/{n}.wasm")).unwrap_or_else(|e| panic!("{n}.wasm: {e}"))
    };
    let asset = if fork {
        addr(&env, circle::USDC)
    } else {
        env.register_stellar_asset_contract_v2(Address::generate(&env))
            .address()
    };
    let member = Address::generate(&env);
    let recovery = Address::generate(&env);
    let agent = Address::generate(&env);
    let authority = Address::generate(&env);
    let vault = Address::generate(&env);
    let mandate = Address::generate(&env);
    let group = BytesN::from_array(&env, &[7u8; 32]);
    let members = SVec::from_array(&env, [member.clone()]);
    let mandate_wasm = wasm("sync_mandate");
    env.register_at(
        &mandate,
        mandate_wasm.as_slice(),
        (
            group.clone(),
            vault.clone(),
            authority.clone(),
            asset.clone(),
            members.clone(),
        ),
    );
    let vault_wasm = wasm("sync_group_vault");
    env.register_at(
        &vault,
        vault_wasm.as_slice(),
        (
            mandate.clone(),
            authority.clone(),
            asset.clone(),
            20u32,
            10_000i128,
        ),
    );
    let far = env.ledger().timestamp() + 4_000_000;
    let params = MandateParams {
        version: 1,
        group_id: group,
        network_id: env.ledger().network_id(),
        vault: vault.clone(),
        authority,
        asset: asset.clone(),
        members,
        pools: SVec::new(&env),
        debt: Debt(None),
        min_liquid_bps: 0,
        max_action: 1,
        max_period_spend: 1,
        period_secs: 1,
        agent_budget: 1,
        agent,
        agent_expires_at: far,
        oracle_max_age: 300,
        oracle_max_dev_bps: 100,
        approval_deadline: far,
        expires_at: far,
        terms_hash: BytesN::from_array(&env, &[9u8; 32]),
    };
    let call = |f: &str, args: SVec<Val>| -> Val {
        env.invoke_contract(&mandate, &Symbol::new(&env, f), args)
    };
    let hash = BytesN::<32>::try_from_val(
        &env,
        &call("propose", (member.clone(), params).into_val(&env)),
    )
    .unwrap();
    call("approve", (member.clone(), hash.clone()).into_val(&env));
    call("activate", (hash.clone(),).into_val(&env));
    World {
        receiver_wasm: wasm("sync_deposit_receiver"),
        env,
        vault,
        mandate,
        asset,
        member,
        recovery,
        mandate_hash: hash,
        circle,
    }
}

impl World {
    /// Base64 XDR of each event of the last invocation: contract|topic,topic|data
    fn events(&self) -> String {
        let all = self.env.events().all();
        all.events()
            .iter()
            .map(|e| {
                let soroban_sdk::xdr::ContractEventBody::V0(body) = &e.body;
                let contract = ScVal::Address(soroban_sdk::xdr::ScAddress::Contract(
                    e.contract_id.clone().unwrap(),
                ));
                let topics: Vec<String> = body.topics.iter().map(b64).collect();
                format!(
                    "{}|{}|{}",
                    b64(&contract),
                    topics.join(","),
                    b64(&body.data)
                )
            })
            .collect::<Vec<_>>()
            .join(";")
    }

    fn run(&mut self, parts: &[&str]) -> String {
        let env = self.env.clone();
        if self.circle.is_some() {
            // Resource use is not what these tests measure, and Circle's calls are not held to a local default.
            env.cost_estimate().disable_resource_limits();
            env.cost_estimate().budget().reset_unlimited();
        }
        match parts {
            ["info"] => {
                let hash = env
                    .deployer()
                    .upload_contract_wasm(self.receiver_wasm.as_slice());
                format!(
                    "ok {} {} {} {} {} {} {}",
                    name(&self.vault),
                    name(&self.asset),
                    name(&self.member),
                    name(&self.recovery),
                    hex(&self.mandate_hash.to_array()),
                    hex(&hash.to_array()),
                    name(&self.mandate)
                )
            }
            ["address"] => format!("ok {}", name(&Address::generate(&env))),
            ["receiver", at, intent] => {
                env.register_at(
                    &addr(&env, at),
                    self.receiver_wasm.as_slice(),
                    (
                        self.vault.clone(),
                        self.asset.clone(),
                        b32(&env, intent),
                        self.member.clone(),
                        self.recovery.clone(),
                    ),
                );
                "ok".into()
            }
            ["mint", to, amount] => {
                StellarAssetClient::new(&env, &self.asset)
                    .mint(&addr(&env, to), &amount.parse().unwrap());
                format!("ok - {}", self.events())
            }
            ["now"] => format!("ok {}", env.ledger().timestamp()),
            ["pins"] => match &self.circle {
                Some(p) => format!("ok {} {}", p.ledger, p.wasm.join(",")),
                None => "err no-fork".into(),
            },
            // Circle's own admin calls, their authorization mocked: the local attester set becomes one test key.
            ["attester", key] => circle::replace_attesters(&env, key),
            ["open", rest @ ..] => {
                env.set_auths(&[]);
                let mut call = vec!["invoke"];
                call.extend_from_slice(rest);
                let answer = self.run(&call);
                env.mock_all_auths();
                answer
            }
            ["time", secs] => {
                let secs: u64 = secs.parse().unwrap();
                env.ledger().with_mut(|l| l.timestamp = secs);
                "ok".into()
            }
            ["instance", contract] => {
                let want = contract.to_string();
                let snapshot = env.to_ledger_snapshot();
                for (_, (entry, _)) in snapshot.ledger_entries.iter() {
                    if let LedgerEntryData::ContractData(d) = &entry.data {
                        if matches!(d.key, ScVal::LedgerKeyContractInstance)
                            && name(
                                &Address::try_from_val(&env, &ScVal::Address(d.contract.clone()))
                                    .unwrap(),
                            ) == want
                        {
                            return format!("ok {}", b64(&d.val));
                        }
                    }
                }
                "ok -".into()
            }
            ["invoke", contract, function, args @ ..] => {
                let mut list: SVec<Val> = SVec::new(&env);
                for a in args {
                    let sc = ScVal::from_xdr_base64(a, Limits::none()).unwrap();
                    list.push_back(Val::try_from_val(&env, &sc).unwrap());
                }
                match env.try_invoke_contract::<Val, soroban_sdk::Error>(
                    &addr(&env, contract),
                    &Symbol::new(&env, function),
                    list,
                ) {
                    Ok(Ok(value)) => {
                        // Events are those of the last invocation, so read them before anything else runs.
                        let events = self.events();
                        let value = ScVal::try_from_val(&env, &value).unwrap();
                        format!("ok {} {}", b64(&value), events)
                    }
                    Err(Ok(e)) => format!("err {}", e.get_code()),
                    other => format!("err host:{}", other.is_err()),
                }
            }
            _ => "err unknown-command".into(),
        }
    }
}

fn main() {
    let dir = std::env::args().nth(1).expect("wasm directory");
    let fork = std::env::args().nth(2).as_deref() == Some("circle");
    let mut world = init(&dir, fork);
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        let parts: Vec<&str> = line.split(' ').collect();
        let answer = world.run(&parts);
        let mut out = stdout.lock();
        writeln!(out, "{answer}").unwrap();
        out.flush().unwrap();
    }
}
