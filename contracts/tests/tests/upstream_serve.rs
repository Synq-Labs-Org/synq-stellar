//! Not a test of its own: the world of `upstream_blend` (release Sync WASM with `SYNC_WASM_DIR`, real Blend v2
//! pool WASM, real SAC, price-mock oracle) served over stdin/stdout, so that the TypeScript keeper, API route and
//! accounting model can run against it (`tests/integration/redemption`). One JSON request per line, one answer per
//! line behind `@@`. Member actions carry exact `mock_auths` trees; signatures are not verified.
//!
//! `<upstream_blend test binary> upstream_serve::serve --exact --ignored --nocapture`

use std::io::{BufRead, Write};

use serde_json::{json, Value};
use soroban_sdk::{
    testutils::{Events as _, Ledger, MockAuth, MockAuthInvoke},
    token::TokenClient,
    vec,
    xdr::{
        LedgerKey, Limits, ReadXdr, ScVal, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanCredentials, WriteXdr,
    },
    Env, IntoVal, InvokeError, TryFromVal, Val,
};
use sync_common::NavQuote;

use super::*;

struct World {
    h: H,
    b: Blend,
    root: u64,
    /// Third parties acting on the pool directly: a borrower, and a lender of the second asset.
    borrower: Address,
    lender: Address,
    /// Everything minted of the base and of the second asset.
    minted: [i128; 2],
}

fn int(v: &Value) -> i128 {
    match v {
        Value::String(s) => s.parse().unwrap(),
        Value::Number(n) => n.as_i64().unwrap() as i128,
        other => panic!("not a number: {other}"),
    }
}

type Call<T, C> = Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>;

/// The returned value, or the contract error code (0 for any other failure, such as authorization).
fn out<T: Into<i128>, C: core::fmt::Debug>(r: Call<T, C>) -> Value {
    match r {
        Ok(Ok(v)) => json!({ "ok": true, "value": v.into().to_string() }),
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => {
            json!({ "ok": false, "code": e.get_code() })
        }
        Err(Err(InvokeError::Contract(c))) => json!({ "ok": false, "code": c }),
        Err(e) => json!({ "ok": false, "code": 0, "detail": format!("{e:?}") }),
        Ok(Err(e)) => panic!("unexpected return value {e:?}"),
    }
}

fn unit<C: core::fmt::Debug>(r: Call<(), C>) -> Value {
    out(match r {
        Ok(Ok(())) => Ok(Ok::<i128, C>(0)),
        Ok(Err(e)) => Ok(Err(e)),
        Err(e) => Err(e),
    })
}

fn b64(v: &impl WriteXdr) -> std::string::String {
    v.to_xdr_base64(Limits::none()).unwrap()
}

fn name(a: &Address) -> std::string::String {
    let s = a.to_string();
    let mut buf = std::vec![0u8; s.len() as usize];
    s.copy_into_slice(&mut buf);
    std::string::String::from_utf8(buf).unwrap()
}

fn at(env: &Env, text: &str) -> Address {
    Address::from_str(env, text)
}

/// Grants exactly what the transaction's entries say, and nothing when it has none.
fn authorize(env: &Env, entries: &Value) {
    let entries = entries.as_array().unwrap();
    if entries.is_empty() {
        env.set_auths(&[]);
        return;
    }
    assert_eq!(entries.len(), 1, "one authorization entry at most");
    let entry =
        SorobanAuthorizationEntry::from_xdr_base64(entries[0].as_str().unwrap(), Limits::none())
            .unwrap();
    let SorobanCredentials::Address(who) = entry.credentials else {
        panic!("unsupported credentials")
    };
    assert!(entry.root_invocation.sub_invocations.is_empty());
    let SorobanAuthorizedFunction::ContractFn(f) = entry.root_invocation.function else {
        panic!("not a contract call")
    };
    let address = |a| Address::try_from_val(env, &ScVal::Address(a)).unwrap();
    let mut args: Vec<Val> = Vec::new(env);
    for a in f.args.iter() {
        args.push_back(Val::try_from_val(env, a).unwrap());
    }
    let contract = address(f.contract_address);
    let fn_name = f.function_name.to_utf8_string().unwrap();
    env.mock_auths(&[MockAuth {
        address: &address(who.address),
        invoke: &MockAuthInvoke {
            contract: &contract,
            fn_name: &fn_name,
            args,
            sub_invokes: &[],
        },
    }]);
}

fn invoke(env: &Env, q: &Value) -> Value {
    authorize(env, &q["auth"]);
    let mut args: Vec<Val> = Vec::new(env);
    for a in q["args"].as_array().unwrap() {
        let v = ScVal::from_xdr_base64(a.as_str().unwrap(), Limits::none()).unwrap();
        args.push_back(Val::try_from_val(env, &v).unwrap());
    }
    let r = env.try_invoke_contract::<Val, soroban_sdk::Error>(
        &at(env, q["contract"].as_str().unwrap()),
        &Symbol::new(env, q["fn"].as_str().unwrap()),
        args,
    );
    match r {
        Ok(Ok(value)) => {
            // Events are those of the last invocation, so read them before anything else runs.
            let events: std::vec::Vec<Value> = env
                .events()
                .all()
                .events()
                .iter()
                .map(|e| {
                    let soroban_sdk::xdr::ContractEventBody::V0(body) = &e.body;
                    let id = soroban_sdk::xdr::ScAddress::Contract(e.contract_id.clone().unwrap());
                    let contract = Address::try_from_val(env, &ScVal::Address(id)).unwrap();
                    json!({ "contract": name(&contract), "topics": body.topics.iter().map(b64).collect::<std::vec::Vec<_>>(), "value": b64(&body.data) })
                })
                .collect();
            json!({ "ok": true, "retval": b64(&ScVal::try_from_val(env, &value).unwrap()), "events": events })
        }
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => {
            json!({ "ok": false, "code": e.get_code() })
        }
        other => json!({ "ok": false, "code": 0, "detail": format!("{other:?}") }),
    }
}

impl World {
    fn new(q: &Value) -> World {
        let debt = q["debt"].as_str().map(|d| d == "base");
        let mut h = world(Opts {
            members: int(&q["members"]) as u32,
            debt_asset_is_base: debt,
            min_liquid_bps: int(&q["minLiquidBps"]) as u32,
            max_exposure_bps: int(&q["maxExposureBps"]) as u32,
            ..Opts::default()
        });
        // The server compares a request's deadline with the wall clock, so a caller may start the ledger there.
        if let Some(time) = q["time"].as_u64() {
            h.env.ledger().with_mut(|l| l.timestamp = time);
        }
        let b = blend(&h);
        h.pool = b.pool.clone();
        h.pool2 = b.pool2.clone();
        h.other_asset = b.xlm.clone();
        h.activate(&h.params(1));
        let root = h.open_root();
        let borrower = Address::generate(&h.env);
        let lender = Address::generate(&h.env);
        let mut w = World {
            h,
            b,
            root,
            borrower,
            lender,
            minted: [0, 0],
        };
        w.minted = [0, 1].map(|i| {
            let token = w.token(i);
            w.holders().iter().map(|a| token.balance(a)).sum()
        });
        w
    }

    fn token(&self, which: usize) -> TokenClient<'_> {
        TokenClient::new(
            &self.h.env,
            if which == 0 {
                &self.h.asset
            } else {
                &self.h.other_asset
            },
        )
    }

    /// Every address that can hold either asset in this world.
    fn holders(&self) -> std::vec::Vec<Address> {
        let h = &self.h;
        let mut all = h.members.clone();
        all.extend([
            h.outsider.clone(),
            h.agent.clone(),
            h.vault.clone(),
            self.b.pool.clone(),
            self.b.pool2.clone(),
            self.borrower.clone(),
            self.lender.clone(),
        ]);
        all
    }

    fn mint(&mut self, which: usize, to: &Address, amount: i128) {
        let asset = if which == 0 {
            self.h.asset.clone()
        } else {
            self.h.other_asset.clone()
        };
        mint_to(&self.h, &asset, to, amount);
        self.minted[which] += amount;
    }

    fn fresh_price(&self) {
        let e = &self.h.env;
        e.mock_all_auths();
        oracle::Client::new(e, &self.b.oracle)
            .set_price(&vec![e, UNIT, UNIT], &e.ledger().timestamp());
        e.set_auths(&[]);
    }

    fn state(&self, q: &Value) -> Value {
        let h = &self.h;
        let pool = PoolClient::new(&h.env, &self.b.pool);
        let positions = pool.get_positions(&h.vault);
        let base = pool.get_reserve(&h.asset);
        let other = pool.get_reserve(&h.other_asset);
        let at = |m: &soroban_sdk::Map<u32, i128>, i: u32| m.get(i).unwrap_or(0).to_string();
        let valuation = match h.v().try_valuation() {
            Ok(Ok(v)) => {
                json!({ "idle": v.idle.to_string(), "positions": v.positions.to_string(), "debt": v.debt.to_string(),
                "nav": v.nav.to_string(), "totalShares": v.total_shares.to_string(), "reservedExits": v.reserved_exits.to_string() })
            }
            _ => Value::Null,
        };
        let requests: std::vec::Vec<Value> = q["requests"]
            .as_array()
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| h.v().request(&(int(id) as u64)))
                    .map(|r| json!({ "id": r.id, "shares": r.shares.to_string(), "earmarked": r.earmarked.to_string() }))
                    .collect()
            })
            .unwrap_or_default();
        let holders = self.holders();
        json!({
            "now": h.env.ledger().timestamp(),
            "valuation": valuation,
            "requests": requests,
            "shares": h.members.iter().map(|m| h.v().shares(m).to_string()).collect::<std::vec::Vec<_>>(),
            "locked": h.members.iter().map(|m| h.v().locked(m).to_string()).collect::<std::vec::Vec<_>>(),
            "wallets": h.members.iter().map(|m| h.balance(m).to_string()).collect::<std::vec::Vec<_>>(),
            "walletsOther": h.members.iter().map(|m| self.token(1).balance(m).to_string()).collect::<std::vec::Vec<_>>(),
            "vaultBalance": h.balance(&h.vault).to_string(),
            "vaultOther": self.token(1).balance(&h.vault).to_string(),
            "poolCash": h.balance(&self.b.pool).to_string(),
            "bSupply": at(&positions.supply, base.config.index),
            "bCollateral": at(&positions.collateral, base.config.index),
            "dBase": at(&positions.liabilities, base.config.index),
            "dOther": at(&positions.liabilities, other.config.index),
            "bRate": base.data.b_rate.to_string(),
            "dRate": base.data.d_rate.to_string(),
            "dRateOther": other.data.d_rate.to_string(),
            "conserved": ([0usize, 1].map(|i| {
                let token = self.token(i);
                holders.iter().map(|a| token.balance(a)).sum::<i128>() == self.minted[i]
            })),
        })
    }

    fn run(&mut self, q: &Value) -> Value {
        let env = self.h.env.clone();
        let member = |key: &str| self.h.members[int(&q[key]) as usize].clone();
        match q["cmd"].as_str().unwrap() {
            "info" => {
                let h = &self.h;
                let hash = |a: &Address| match a.executable() {
                    Some(soroban_sdk::Executable::Wasm(w)) => w
                        .to_array()
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<std::string::String>(),
                    _ => "native".into(),
                };
                json!({
                    "vault": name(&h.vault), "mandate": name(&h.mandate), "authority": name(&h.authority),
                    "asset": name(&h.asset), "other": name(&h.other_asset), "pool": name(&self.b.pool),
                    "members": h.members.iter().map(name).collect::<std::vec::Vec<_>>(),
                    "wasm": { "mandate": hash(&h.mandate), "authority": hash(&h.authority), "vault": hash(&h.vault), "pool": hash(&self.b.pool) },
                })
            }
            "state" => self.state(q),
            "ledger" => {
                json!({ "sequence": env.ledger().sequence(), "time": env.ledger().timestamp() })
            }
            "entries" => {
                let snapshot = env.to_ledger_snapshot();
                let found: std::vec::Vec<Value> = q["keys"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|k| {
                        let want = LedgerKey::from_xdr_base64(k.as_str().unwrap(), Limits::none())
                            .unwrap();
                        snapshot
                            .ledger_entries
                            .iter()
                            .find(|(key, _)| **key == want)
                            .map(|(_, (entry, _))| json!({ "key": k, "val": b64(&entry.data) }))
                    })
                    .collect();
                json!(found)
            }
            // A dry run on a copy of the ledger: nothing it does is kept.
            "sim" => {
                let mut copy = Env::from_snapshot(env.to_snapshot());
                copy.set_config(soroban_sdk::testutils::EnvTestConfig {
                    capture_snapshot_at_drop: false,
                });
                copy.cost_estimate().budget().reset_unlimited();
                invoke(&copy, q)
            }
            "send" => {
                let answer = invoke(&env, q);
                env.ledger().with_mut(|l| {
                    l.timestamp += 5;
                    l.sequence_number += 1;
                });
                answer
            }
            "advance" => {
                self.h.advance(int(&q["secs"]) as u64);
                self.fresh_price();
                json!({ "ok": true })
            }
            "exec" => {
                let act = match q["action"].as_str().unwrap() {
                    "SUPPLY" => action::SUPPLY,
                    "SUPPLY_COLLATERAL" => action::SUPPLY_COLLATERAL,
                    "WITHDRAW" => action::WITHDRAW,
                    "WITHDRAW_COLLATERAL" => action::WITHDRAW_COLLATERAL,
                    "BORROW" => action::BORROW,
                    "REPAY" => action::REPAY,
                    other => panic!("unknown action {other}"),
                };
                self.fresh_price();
                out(self
                    .h
                    .try_exec(&self.h.ticket(self.root, act, int(&q["amount"]))))
            }
            "deposit" => {
                let m = member("member");
                let debt = self
                    .h
                    .v()
                    .try_valuation()
                    .ok()
                    .and_then(Result::ok)
                    .map_or(0, |v| v.debt);
                let quote = NavQuote {
                    ledger: env.ledger().sequence(),
                    total_shares: 0,
                    liabilities: debt,
                };
                out(self.h.try_deposit(
                    &m,
                    int(&q["amount"]),
                    int(&q["minShares"]),
                    &self.h.key(),
                    &self.h.hash(),
                    &quote,
                ))
            }
            "request" => {
                let m = member("member");
                let (shares, min_out) = (int(&q["shares"]), int(&q["minOut"]));
                let deadline = env.ledger().timestamp() + int(&q["ttl"]) as u64;
                self.h.auth(
                    &m,
                    &self.h.vault,
                    "request_redeem",
                    (m.clone(), shares, min_out, deadline).into_val(&env),
                );
                out(
                    match self
                        .h
                        .v()
                        .try_request_redeem(&m, &shares, &min_out, &deadline)
                    {
                        Ok(Ok(id)) => Ok(Ok::<i128, soroban_sdk::Error>(id as i128)),
                        Ok(Err(e)) => panic!("{e:?}"),
                        Err(e) => Err(e),
                    },
                )
            }
            "cancel" => {
                let (m, id) = (member("member"), int(&q["id"]) as u64);
                self.h.auth(
                    &m,
                    &self.h.vault,
                    "cancel_redeem",
                    (m.clone(), id).into_val(&env),
                );
                unit(self.h.v().try_cancel_redeem(&m, &id))
            }
            "redeem" => {
                self.h.no_auth();
                out(self.h.v().try_execute_redeem(&(int(&q["id"]) as u64)))
            }
            "release" => {
                self.h.no_auth();
                out(self.h.v().try_release_excess(&(int(&q["id"]) as u64)))
            }
            "unwind" => {
                out(self
                    .h
                    .try_unwind(&member("member"), int(&q["id"]) as u64, &self.b.pool))
            }
            "repay_debt" => {
                let asset = if q["asset"] == "base" {
                    self.h.asset.clone()
                } else {
                    self.h.other_asset.clone()
                };
                self.fresh_price();
                out(self.h.try_repay(
                    &member("member"),
                    &self.b.pool,
                    &asset,
                    int(&q["amount"]),
                    q["fromWallet"].as_bool().unwrap(),
                ))
            }
            "mint" => {
                let to = member("member");
                self.mint(usize::from(q["asset"] != "base"), &to, int(&q["amount"]));
                json!({ "ok": true })
            }
            // Blend request types: 0 supply, 2 supply collateral, 4 borrow, 5 repay.
            "third" => {
                let kind = int(&q["type"]) as u32;
                let which = usize::from(q["asset"] != "base");
                let amount = int(&q["amount"]);
                let who = if q["who"] == "lender" {
                    self.lender.clone()
                } else {
                    self.borrower.clone()
                };
                if matches!(kind, 0 | 2 | 5) {
                    self.mint(which, &who, amount);
                }
                let asset = if which == 0 {
                    self.h.asset.clone()
                } else {
                    self.h.other_asset.clone()
                };
                self.fresh_price();
                third(&self.h, &self.b.pool, &who, kind, &asset, amount);
                json!({ "ok": true })
            }
            other => panic!("unknown command {other}"),
        }
    }
}

fn mint_to(h: &H, asset: &Address, to: &Address, amount: i128) {
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, asset).mint(to, &amount);
    h.env.set_auths(&[]);
}

fn third(h: &H, pool: &Address, who: &Address, request_type: u32, asset: &Address, amount: i128) {
    h.env.mock_all_auths();
    PoolClient::new(&h.env, pool).submit(
        who,
        who,
        who,
        &vec![
            &h.env,
            Request {
                request_type,
                address: asset.clone(),
                amount,
            },
        ],
    );
    h.env.set_auths(&[]);
}

#[test]
#[ignore = "a server for tests/integration/redemption, not a test"]
fn serve() {
    let mut current: Option<World> = None;
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let q: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let answer = if q["cmd"] == "world" {
            current = Some(World::new(&q));
            current.as_mut().unwrap().run(&json!({ "cmd": "info" }))
        } else {
            current.as_mut().expect("no world yet").run(&q)
        };
        let mut out = stdout.lock();
        writeln!(out, "\n@@{answer}").unwrap();
        out.flush().unwrap();
    }
}
