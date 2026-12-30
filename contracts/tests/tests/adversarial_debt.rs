//! P15-T01, the debt entry points (`BORROW`, `REPAY`, `repay_debt`), which a shared group cannot have.
//! LOCAL_UPSTREAM, a module of `upstream_blend.rs`: the real Blend v2 pool WASM and the released mandate,
//! authority and vault WASM from `SYNC_WASM_DIR`, which must be set. Oracle prices are fixtures.
//! `ADV_OUT=<dir>` writes the result as JSON with `ADV_SOURCE` as the source commit. `ADV_ANY_WASM=1`
//! loads unreleased WASM (deliberate fault runs only) and writes nothing.

use super::*;
use soroban_sdk::{
    testutils::{MockAuth, MockAuthInvoke},
    token::TokenClient,
    Env, IntoVal, Val,
};

const SEED: u64 = 0x5EED_2026_1223_0102;
const BLEND_POOL_WASM: &str = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";

fn sha256(e: &Env, bytes: &[u8]) -> std::string::String {
    e.crypto()
        .sha256(&soroban_sdk::Bytes::from_slice(e, bytes))
        .to_array()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Hashes of the code under test. Fails unless the contracts come from `SYNC_WASM_DIR` and, outside a
/// fault run, are the released ones listed in `contracts/README.md`.
fn released(e: &Env) -> serde_json::Map<std::string::String, serde_json::Value> {
    let dir = std::env::var("SYNC_WASM_DIR")
        .expect("set SYNC_WASM_DIR to the released WASM; source builds do not count here");
    let readme =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../README.md")).unwrap();
    let mut hashes = serde_json::Map::new();
    for name in ["sync_mandate", "sync_authority", "sync_group_vault"] {
        let got = sha256(e, &std::fs::read(format!("{dir}/{name}.wasm")).unwrap());
        let row = readme
            .lines()
            .find(|l| l.starts_with(&format!("| {name}.wasm ")))
            .unwrap();
        if std::env::var("ADV_ANY_WASM").is_err() {
            assert!(row.contains(&got), "{name}.wasm is not the released one");
        }
        hashes.insert(name.into(), got.into());
    }
    hashes
}

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

#[test]
fn unauthorised_debt_calls_change_nothing() {
    let mut h = world(Opts {
        members: 1,
        debt_asset_is_base: Some(true),
        ..Opts::default()
    });
    let hashes = released(&h.env);
    assert_eq!(sha256(&h.env, pool::WASM), BLEND_POOL_WASM);
    let b = blend(&h);
    h.pool = b.pool.clone();
    h.activate(&h.params(1));
    let owner = h.members[0].clone();
    h.deposit(&owner, 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 100 * UNIT));
    let e = h.env.clone();
    let token = TokenClient::new(&e, &h.asset);

    let fingerprint = || {
        let mut out = std::vec::Vec::new();
        for who in [&h.vault, &owner, &h.agent, &h.outsider, &b.pool] {
            out.push(format!("{}", token.balance(who)));
            out.push(format!("{}", h.v().shares(who)));
            out.push(format!("{}", token.allowance(&h.vault, who)));
            out.push(format!("{}", token.allowance(&owner, who)));
        }
        out.push(format!("{:?}", h.val()));
        out.push(format!("{:?}", h.v().position(&b.pool)));
        out.push(format!("{:?}", h.a().lease(&root)));
        out
    };
    // (name, required signer, arguments, amount pulled from the signer's wallet)
    let repay = |who: &Address, amount: i128, from_wallet: bool| -> Vec<Val> {
        (
            who.clone(),
            b.pool.clone(),
            h.asset.clone(),
            amount,
            from_wallet,
        )
            .into_val(&e)
    };
    let calls: [(&str, Address, &str, i128, bool); 4] = [
        ("borrow", h.agent.clone(), "execute", UNIT, false),
        ("repay", h.agent.clone(), "execute", UNIT, false),
        (
            "repay_debt from vault cash",
            owner.clone(),
            "repay_debt",
            UNIT,
            false,
        ),
        (
            "repay_debt from wallet",
            owner.clone(),
            "repay_debt",
            UNIT,
            true,
        ),
    ];
    let mut rng = Rng(SEED);
    let mut rows = std::vec::Vec::new();
    for (name, signer, f, amount, from_wallet) in calls {
        let ticket = match name {
            "borrow" => Some(h.ticket(root, action::BORROW, amount)),
            "repay" => Some(h.ticket(root, action::REPAY, amount)),
            _ => None,
        };
        let args_with = |amount: i128| -> Vec<Val> {
            match &ticket {
                Some(t) => {
                    let mut t = t.clone();
                    t.amount = amount;
                    (t,).into_val(&e)
                }
                None => repay(&owner, amount, from_wallet),
            }
        };
        let args = args_with(amount);
        // Signs `signed` as `who`, with the wallet transfer nested when the call pulls one.
        let submit = |who: Option<&Address>, signed: Vec<Val>, sent: Vec<Val>, pay: i128| {
            match who {
                None => e.set_auths(&[]),
                Some(who) => {
                    let sub_args: Vec<Val> = (who.clone(), h.vault.clone(), pay).into_val(&e);
                    let sub = [MockAuthInvoke {
                        contract: &h.asset,
                        fn_name: "transfer",
                        args: sub_args,
                        sub_invokes: &[],
                    }];
                    e.mock_auths(&[MockAuth {
                        address: who,
                        invoke: &MockAuthInvoke {
                            contract: &h.vault,
                            fn_name: f,
                            args: signed,
                            sub_invokes: if from_wallet { &sub } else { &[] },
                        },
                    }]);
                }
            }
            let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
                &h.vault,
                &Symbol::new(&e, f),
                sent,
            );
            e.set_auths(&[]);
            r.is_ok()
        };
        let before = fingerprint();
        for n in 0..250 {
            let other = [&h.agent, &h.outsider, &owner][rng.below(3) as usize];
            let less = amount - 1 - rng.below(1_000) as i128;
            let ok = match rng.below(5) {
                0 => submit(None, args.clone(), args.clone(), amount),
                1 if *other != signer => submit(Some(other), args.clone(), args.clone(), amount),
                2 => submit(Some(&signer), args_with(less), args.clone(), amount),
                3 => submit(Some(&signer), args.clone(), args_with(less), amount),
                // A stranger in its own name, and with its own money.
                _ => {
                    let c: Vec<Val> = match &ticket {
                        Some(t) => {
                            let mut t = t.clone();
                            t.agent = h.outsider.clone();
                            (t,).into_val(&e)
                        }
                        None => repay(&h.outsider, amount, from_wallet),
                    };
                    submit(Some(&h.outsider), c.clone(), c, amount)
                }
            };
            assert!(!ok, "{name}: attempt {n} succeeded");
            assert_eq!(before, fingerprint(), "{name}: attempt {n} changed state");
        }
        assert!(
            submit(Some(&signer), args.clone(), args.clone(), amount),
            "{name}: control"
        );
        assert_ne!(before, fingerprint(), "{name}: control changed nothing");
        println!("{name}: 250 refused, state unchanged; authorised control succeeded");
        rows.push(serde_json::json!({ "call": name, "refused": 250, "control": "signed by the principal" }));
    }
    println!("debt calls seed {SEED:#x}");
    let out = std::env::var("ADV_OUT").ok();
    if let Some(dir) = out.filter(|_| std::env::var("ADV_ANY_WASM").is_err()) {
        let result = serde_json::json!({
            "test": "unauthorised_debt_calls_change_nothing",
            "case": "P15-T01",
            "result": "PASS",
            "evidence_class": "LOCAL_UPSTREAM",
            "source_commit": std::env::var("ADV_SOURCE").ok(),
            "unix_time": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs(),
            "network": "local host; nothing sent; oracle prices are fixtures",
            "released_wasm_sha256": hashes,
            "upstream_wasm_sha256": { "blend_pool": BLEND_POOL_WASM },
            "seed": format!("{SEED:#x}"),
            "observed": { "calls": rows, "state_changes_from_refused_calls": 0 },
        });
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            format!("{dir}/unauthorised_debt_calls_change_nothing.json"),
            serde_json::to_string_pretty(&result).unwrap() + "\n",
        )
        .unwrap();
    }
}
