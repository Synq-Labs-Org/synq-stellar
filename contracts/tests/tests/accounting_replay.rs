//! P15-T02: the accounting reference model's vectors (`tests/model/accounting`) replayed on the vault,
//! mandate and authority WASM, comparing every step.
//!
//! Evidence class LOCAL_UNIT: released WASM and the real Stellar Asset Contract in the local host, but the
//! two positions are the hand-written `FixtureVenue`. Nothing here says anything about a real venue.
//! Authorization uses explicit `mock_auths` trees. Borrowing, `repay_debt`, `redeem_in_kind`,
//! `cancel_intent` and lease budgets are not exercised.
//!
//! `SYNC_WASM_DIR=<released wasm> cargo test -p sync-tests --test main accounting_replay -- --ignored`
//! `REPLAY_VECTORS` another vector file; `REPLAY_OUT` writes the result as JSON; `REPLAY_SOURCE` the source
//! commit recorded in it; `REPLAY_ANY_WASM=1` accepts unreleased WASM (deliberate fault runs only).

use std::collections::BTreeMap;

use serde_json::{json, Value};
use soroban_sdk::testutils::Ledger as _;
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::{Address, BytesN, Env, IntoVal, InvokeError, Vec};
use sync_common::{action, Intent, MandateParams, PoolRule};
use sync_tests::venue_fixture::{deploy, Behaviour, FixtureVenueClient};
use sync_tests::*;

const RELEASE: [(&str, &str); 3] = [
    (
        "sync_mandate",
        "fedb4b1e9c741d5fc2e4bd22f44a98f21e63cb057e4b068e64c4fa26b6bfb537",
    ),
    (
        "sync_authority",
        "1598aa8a59657d47ff31c56c3bff93b7013a3691a60a3070db07c33f28833245",
    ),
    (
        "sync_group_vault",
        "2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d",
    ),
];
const WALLET: i128 = 1_000_000_000_000_000;
const RESERVE: i128 = 1_000_000_000_000_000_000_000_000_000_000_000;

pub(crate) fn wasm() -> (
    std::vec::Vec<std::vec::Vec<u8>>,
    BTreeMap<&'static str, String>,
) {
    let dir = std::env::var("SYNC_WASM_DIR").expect("set SYNC_WASM_DIR to the released WASM");
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let mut all = std::vec::Vec::new();
    let mut hashes = BTreeMap::new();
    for (name, released) in RELEASE {
        let bytes = std::fs::read(format!("{dir}/{name}.wasm")).unwrap();
        let hash: String = env
            .crypto()
            .sha256(&soroban_sdk::Bytes::from_slice(&env, &bytes))
            .to_array()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if std::env::var("REPLAY_ANY_WASM").is_err() {
            assert_eq!(hash, released, "{name}.wasm is not the released one");
        }
        hashes.insert(name, hash);
        all.push(bytes);
    }
    (all, hashes)
}

fn int(v: &Value) -> i128 {
    match v {
        Value::String(s) => s.parse().unwrap(),
        Value::Number(n) => n.as_i64().unwrap() as i128,
        other => panic!("not a number: {other}"),
    }
}

fn ints(v: &Value) -> std::vec::Vec<i128> {
    v.as_array().unwrap().iter().map(int).collect()
}

type Call<T, C> = Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>;

/// The returned value, or the contract error code (0 for any other failure, such as authorization).
fn out<T: Into<i128>, C: core::fmt::Debug>(r: Call<T, C>) -> Result<i128, u32> {
    match r {
        Ok(Ok(v)) => Ok(v.into()),
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => Err(e.get_code()),
        Err(Err(InvokeError::Contract(c))) => Err(c),
        Err(_) => Err(0),
        Ok(Err(e)) => panic!("unexpected return value {e:?}"),
    }
}

fn unit<C: core::fmt::Debug>(r: Call<(), C>) -> Result<i128, u32> {
    out(match r {
        Ok(Ok(())) => Ok(Ok::<i128, C>(0)),
        Ok(Err(e)) => Ok(Err(e)),
        Err(e) => Err(e),
    })
}

/// Contract codes that mean what the model's refusal means.
fn allowed(op: &str, error: &str) -> &'static [u32] {
    match (op, error) {
        (_, "Paused") => &[304, 202],
        ("enter" | "exit", "InvalidAmount") => &[221, 314, 325, 0],
        ("unwind_for_exit", "InvalidAmount") => &[325, 328],
        ("register_intent", "InvalidAmount") => &[311, 308],
        ("deposit_from", "InvalidAmount" | "Expired") => &[311, 308],
        ("borrow" | "repay", _) => &[219, 221],
        (_, "InvalidAmount") => &[311],
        (_, "BelowMinimum") => &[311, 312],
        (_, "Insolvent") => &[313],
        (_, "MinShares") => &[312],
        (_, "UnknownIntent") => &[318],
        (_, "IntentUsed") => &[320],
        (_, "HashMismatch") => &[306],
        (_, "Expired") => &[308],
        (_, "InsufficientShares") => &[321],
        (_, "Deadline") => &[340],
        (_, "UnknownRequest") => &[322],
        (_, "NotOwner") => &[323, 0],
        (_, "MinOut") => &[324, 326],
        (_, "InsufficientLiquidity" | "Illiquid") => &[325],
        (_, "NothingToUnwind") => &[327],
        ("enter", "NoEffect") => &[314, 0],
        (_, "Deviation") => &[353],
        (_, "LiquidReserve") => &[333],
        (_, "Exposure") => &[334],
        ("execute_redeem", "disagrees:zero-payout") => &[326],
        ("exit" | "unwind_for_exit", "disagrees:zero-proceeds-sale") => &[314, 325],
        ("deposit_from", "disagrees:intent-expiry-second") => &[308],
        ("enter", "disagrees:reserve-rounding") => &[333],
        _ => &[],
    }
}

/// Everything read back from the contracts after a step.
#[derive(Clone, Debug, PartialEq)]
struct Snap {
    idle: i128,
    nav: i128,
    total: i128,
    earmarked: i128,
    shares: std::vec::Vec<i128>,
    locked: std::vec::Vec<i128>,
    wallets: std::vec::Vec<i128>,
    receipts: std::vec::Vec<i128>,
    prices: std::vec::Vec<i128>,
    claims: std::vec::Vec<i128>,
    /// Token balances of the vault and of the venues' reserves.
    vault: i128,
    reserves: i128,
}

struct World {
    h: H,
    venues: [Address; 2],
    reserves: [Address; 2],
    params: MandateParams,
    root: u64,
    paused: bool,
    /// Fill and liquidity of each venue, in bps.
    market: [(i128, i128); 2],
    /// Live requests: id to (owner, shares, deadline).
    requests: BTreeMap<u64, (usize, i128, u64)>,
    intents: std::vec::Vec<BytesN<32>>,
    donated: i128,
}

impl World {
    fn new(config: &Value, code: &[std::vec::Vec<u8>]) -> World {
        let count = int(&config["members"]) as u32;
        assert_eq!(count, int(&config["founders"]) as u32);
        let h = H::with(Opts {
            members: count,
            activate: false,
            ..Opts::default()
        });
        let e = &h.env;
        let mut founders = Vec::new(e);
        for m in &h.members {
            founders.push_back(m.clone());
        }
        e.register_at(
            &h.mandate,
            code[0].as_slice(),
            (
                h.group_id.clone(),
                h.vault.clone(),
                h.authority.clone(),
                h.asset.clone(),
                founders,
            ),
        );
        e.register_at(
            &h.authority,
            code[1].as_slice(),
            (h.mandate.clone(), h.vault.clone()),
        );
        e.register_at(
            &h.vault,
            code[2].as_slice(),
            (
                h.mandate.clone(),
                h.authority.clone(),
                h.asset.clone(),
                QUOTE_AGE,
                int(&config["minFirstDeposit"]),
            ),
        );
        let venues = [deploy(e, &h.vault, &h.asset), deploy(e, &h.vault, &h.asset)];
        let reserves = [0, 1].map(|i| FixtureVenueClient::new(e, &venues[i]).reserve());
        e.mock_all_auths();
        let asset = StellarAssetClient::new(e, &h.asset);
        for m in &h.members {
            asset.mint(m, &(WALLET - h.balance(m)));
        }
        for r in &reserves {
            asset.mint(r, &RESERVE);
        }
        e.set_auths(&[]);

        let mut params = h.params(1);
        let mut sorted = venues.clone();
        sorted.sort();
        let mut rules = Vec::new(e);
        for v in sorted {
            rules.push_back(PoolRule {
                wasm_hash: h.wasm_hash(&v),
                pool: v,
                max_exposure_bps: int(&config["maxExposureBps"]) as u32,
            });
        }
        params.pools = rules;
        params.min_liquid_bps = int(&config["minLiquidBps"]) as u32;
        params.oracle_max_dev_bps = int(&config["devBps"]) as u32;
        params.max_action = i128::MAX / 4;
        params.max_period_spend = i128::MAX / 4;
        params.agent_budget = i128::MAX / 4;
        params.expires_at = 1 << 40;
        params.agent_expires_at = 1 << 40;
        h.activate(&params);
        let root = h.open_root();
        World {
            h,
            venues,
            reserves,
            params,
            root,
            paused: false,
            market: [(10_000, 10_000); 2],
            requests: BTreeMap::new(),
            intents: std::vec::Vec::new(),
            donated: 0,
        }
    }

    fn venue(&self, pos: usize) -> FixtureVenueClient<'_> {
        FixtureVenueClient::new(&self.h.env, &self.venues[pos])
    }

    fn held(&self, pos: usize) -> i128 {
        self.h
            .v()
            .venue_position(&self.venues[pos])
            .map_or(0, |p| p.held)
    }

    fn snap(&self) -> Snap {
        let h = &self.h;
        let v = h.val();
        let shares: std::vec::Vec<i128> = h.members.iter().map(|m| h.v().shares(m)).collect();
        let claims = shares
            .iter()
            .map(|s| {
                if v.total_shares == 0 || v.nav <= 0 {
                    0
                } else {
                    s * v.nav / v.total_shares
                }
            })
            .collect();
        Snap {
            idle: v.idle,
            nav: v.nav,
            total: v.total_shares,
            earmarked: self
                .requests
                .keys()
                .map(|id| h.v().request(id).unwrap().earmarked)
                .sum(),
            locked: h.members.iter().map(|m| h.v().locked(m)).collect(),
            wallets: h.members.iter().map(|m| h.balance(m)).collect(),
            receipts: (0..2).map(|i| self.held(i)).collect(),
            prices: (0..2).map(|i| self.venue(i).price()).collect(),
            vault: h.balance(&h.vault),
            reserves: self
                .reserves
                .iter()
                .chain(&self.venues)
                .map(|a| h.balance(a))
                .sum(),
            shares,
            claims,
        }
    }

    /// Makes the call a step describes. `None` when the step is not a contract call.
    fn call(&mut self, s: &Value, ok: bool) -> Option<Result<i128, u32>> {
        let op = s["op"].as_str().unwrap();
        let member = |key: &str| self.h.members[int(&s[key]) as usize].clone();
        let now = self.h.env.ledger().timestamp();
        Some(match op {
            "deposit" => {
                let q = self.h.quote();
                out(self.h.try_deposit(
                    &member("member"),
                    int(&s["amount"]),
                    int(&s["minShares"]),
                    &self.h.key(),
                    &self.h.hash(),
                    &q,
                ))
            }
            "register_intent" => {
                let m = member("member");
                let i = Intent {
                    id: self.h.key(),
                    member: m.clone(),
                    receiver: m.clone(),
                    max_amount: int(&s["maxAmount"]),
                    min_shares: int(&s["minShares"]),
                    mandate_hash: self.h.hash(),
                    expires_at: now + int(&s["ttl"]) as u64,
                };
                self.h.auth(
                    &m,
                    &self.h.vault,
                    "register_intent",
                    (i.clone(),).into_val(&self.h.env),
                );
                let r = unit(self.h.v().try_register_intent(&i));
                if r.is_ok() {
                    self.intents.push(i.id);
                }
                r
            }
            "deposit_from" => {
                let index = int(&s["intent"]) as usize;
                let (id, m) = match self.intents.get(index) {
                    Some(id) => (id.clone(), self.h.v().intent(id).unwrap().member),
                    None => (self.h.key(), self.h.members[0].clone()),
                };
                let amount = int(&s["amount"]);
                self.h.auth_paying(
                    &m,
                    &self.h.vault,
                    "deposit_from",
                    (m.clone(), id.clone(), amount).into_val(&self.h.env),
                    &self.h.vault,
                    amount,
                );
                out(self.h.v().try_deposit_from(&m, &id, &amount))
            }
            "donate" => {
                let amount = int(&s["amount"]);
                self.h.donate(&member("member"), &self.h.vault, amount);
                self.donated += amount;
                Ok(0)
            }
            "request_redeem" => {
                let m = member("member");
                let (shares, min_out) = (int(&s["shares"]), int(&s["minOut"]));
                let deadline = now + int(&s["ttl"]) as u64;
                self.h.auth(
                    &m,
                    &self.h.vault,
                    "request_redeem",
                    (m.clone(), shares, min_out, deadline).into_val(&self.h.env),
                );
                let r = out(
                    match self
                        .h
                        .v()
                        .try_request_redeem(&m, &shares, &min_out, &deadline)
                    {
                        Ok(Ok(id)) => Ok(Ok::<i128, soroban_sdk::Error>(id as i128)),
                        Ok(Err(e)) => panic!("{e:?}"),
                        Err(e) => Err(e),
                    },
                );
                if let Ok(id) = r {
                    self.requests
                        .insert(id as u64, (int(&s["member"]) as usize, shares, deadline));
                }
                r
            }
            "cancel_redeem" => {
                let id = int(&s["id"]) as u64;
                let caller = member("caller");
                let (owner, deadline) = match self.requests.get(&id) {
                    Some((o, _, d)) => (self.h.members[*o].clone(), *d),
                    None => (caller.clone(), u64::MAX),
                };
                if caller != owner && now > deadline {
                    self.h.no_auth();
                } else {
                    self.h.auth(
                        &caller,
                        &self.h.vault,
                        "cancel_redeem",
                        (owner.clone(), id).into_val(&self.h.env),
                    );
                }
                let r = unit(self.h.v().try_cancel_redeem(&owner, &id));
                if r.is_ok() {
                    self.requests.remove(&id);
                }
                r
            }
            "execute_redeem" => {
                let id = int(&s["id"]) as u64;
                self.h.no_auth();
                let r = out(self.h.v().try_execute_redeem(&id));
                if r.is_ok() {
                    self.requests.remove(&id);
                }
                r
            }
            "release_excess" => {
                self.h.no_auth();
                out(self.h.v().try_release_excess(&(int(&s["id"]) as u64)))
            }
            "unwind_for_exit" => {
                let pos = int(&s["pos"]) as usize;
                let mut b = Behaviour::honest();
                b.deliver_bps = self.market[pos].0 as u32;
                b.max_exit = self.held(pos) * self.market[pos].1 / 10_000;
                self.venue(pos).set_behaviour(&b);
                out(self
                    .h
                    .try_unwind(&member("member"), int(&s["id"]) as u64, &self.venues[pos]))
            }
            "enter" | "exit" | "borrow" | "repay" => {
                let act = match op {
                    "enter" => action::ENTER,
                    "exit" => action::EXIT,
                    "borrow" => action::BORROW,
                    _ => action::REPAY,
                };
                let mut t = self.h.ticket(self.root, act, int(&s["amount"]));
                let pos = s["pos"].as_i64().unwrap_or(0) as usize;
                t.pool = self.venues[pos].clone();
                out(self.h.try_exec(&t))
            }
            "price" => {
                let v = self.venue(int(&s["pos"]) as usize);
                v.set_price(&(v.price() * int(&s["bps"]) / 10_000));
                Ok(0)
            }
            "venue" => {
                let pos = int(&s["pos"]) as usize;
                self.market[pos] = (10_000 - int(&s["slipBps"]), int(&s["liquidBps"]));
                let mut b = Behaviour::honest();
                b.deliver_bps = self.market[pos].0 as u32;
                self.venue(pos).set_behaviour(&b);
                Ok(0)
            }
            "advance" => {
                self.h
                    .env
                    .ledger()
                    .with_mut(|l| l.timestamp += int(&s["seconds"]) as u64);
                Ok(0)
            }
            "pause" => {
                if s["paused"].as_bool().unwrap() {
                    self.h.pause(&self.h.members[0]);
                    self.paused = true;
                } else if self.paused {
                    // Only a new mandate version unpauses, and it needs a new root lease.
                    self.params.version += 1;
                    self.params.approval_deadline = now + 10_000;
                    self.h.activate(&self.params);
                    self.root = self.h.open_root();
                    self.paused = false;
                }
                Ok(0)
            }
            "interest" => {
                assert!(!ok, "debt is not replayed");
                return None;
            }
            other => panic!("unknown operation {other}"),
        })
    }

    /// Properties checked from the contracts' own answers, whatever the model says.
    fn invariants(
        &self,
        s: &Value,
        value: i128,
        a: &Snap,
        b: &Snap,
        minted: i128,
        dev: i128,
    ) -> Result<(), String> {
        let check = |c: bool, what: &str| {
            if c {
                Ok(())
            } else {
                Err(format!("invariant: {what}"))
            }
        };
        let op = s["op"].as_str().unwrap();
        check(
            b.shares.iter().sum::<i128>() == b.total,
            "shares do not add up to the total",
        )?;
        for i in 0..b.shares.len() {
            let pending: i128 = self
                .requests
                .values()
                .filter(|r| r.0 == i)
                .map(|r| r.1)
                .sum();
            check(
                b.locked[i] == pending && pending <= b.shares[i],
                "locked shares",
            )?;
        }
        check(b.earmarked <= b.idle, "earmarks exceed tracked cash")?;
        check(
            b.vault == b.idle + self.donated,
            "vault balance differs from tracked cash plus donations",
        )?;
        check(
            b.wallets.iter().sum::<i128>() + b.vault + b.reserves == minted,
            "tokens appeared or vanished",
        )?;
        check(b.claims.iter().sum::<i128>() <= b.nav, "claims exceed NAV")?;
        let member_op = matches!(
            op,
            "deposit"
                | "deposit_from"
                | "register_intent"
                | "donate"
                | "request_redeem"
                | "cancel_redeem"
                | "execute_redeem"
                | "release_excess"
        );
        if member_op && a.total > 0 && b.total > 0 {
            check(b.nav * a.total >= a.nav * b.total, "price per share fell")?;
        }
        if matches!(op, "deposit" | "deposit_from") {
            let amount = int(&s["amount"]);
            check(
                b.nav - a.nav == amount,
                "deposit changed NAV by another amount",
            )?;
            if a.total > 0 {
                let venues = a.nav - a.idle;
                let priced = a.nav + (venues * dev + 9_999) / 10_000;
                check(
                    value * priced <= amount * a.total && (value + 1) * priced > amount * a.total,
                    "mint is not the floor",
                )?;
            }
        }
        if op == "execute_redeem" {
            let id = int(&s["id"]) as u64;
            let shares = a.total - b.total;
            check(
                value * a.total <= shares * a.nav && (value + 1) * a.total > shares * a.nav,
                "payout is not the floor",
            )?;
            check(
                a.nav - b.nav == value,
                "payout differs from the NAV removed",
            )?;
            // Free cash and this request's own earmark only.
            check(
                !self.requests.contains_key(&id) && b.idle >= b.earmarked,
                "paid from reserved cash",
            )?;
        }
        Ok(())
    }
}

struct Tally {
    steps: u64,
    accepted: u64,
    refused: u64,
    ops: BTreeMap<String, u64>,
    refusals: BTreeMap<String, u64>,
}

fn replay(
    vector: &Value,
    code: &[std::vec::Vec<u8>],
    t: &mut Tally,
) -> Result<(), (usize, String)> {
    let mut w = World::new(&vector["config"], code);
    let dev = int(&vector["config"]["devBps"]);
    let mut prev = w.snap();
    let minted = prev.wallets.iter().sum::<i128>() + prev.vault + prev.reserves;
    for (i, s) in vector["steps"].as_array().unwrap().iter().enumerate() {
        let op = s["op"].as_str().unwrap();
        let ok = s["ok"].as_bool().unwrap();
        let Some(got) = w.call(s, ok) else { continue };
        let now = w.snap();
        t.steps += 1;
        let fail = |what: String| Err((i, format!("{op}: {what}; step {s}")));
        match (ok, got) {
            (true, Err(c)) => return fail(format!("model accepted, vault refused with {c}")),
            (false, Ok(v)) => {
                return fail(format!(
                    "model refused ({}), vault returned {v}",
                    s["error"]
                ))
            }
            (false, Err(c)) => {
                t.refused += 1;
                let error = s["error"].as_str().unwrap();
                *t.refusals
                    .entry(format!("{op} {error} -> {c}"))
                    .or_default() += 1;
                // The vault checks some things in another order than the model; these are the only cases.
                let order = match (op, error, c) {
                    // No position in that venue is checked before whether anything is lacking.
                    ("unwind_for_exit", "NothingToUnwind", 328) => {
                        w.held(int(&s["pos"]) as usize) == 0
                    }
                    // The deadline cap is checked before the free shares.
                    ("request_redeem", "InsufficientShares", 340) => {
                        int(&s["ttl"]) > MAX_REDEEM_SECS as i128
                    }
                    // A sale that would bring nothing back fails as a transfer mismatch before the price bound.
                    ("exit" | "unwind_for_exit", "Deviation", 314) => true,
                    // The authority's pause check comes before the lease's actions; a zero amount before a pause.
                    ("borrow", "BorrowDenied", 202) | ("repay", "InvalidAmount", 202) => w.paused,
                    ("deposit" | "deposit_from", "Paused", 311) => int(&s["amount"]) <= 0,
                    // Selling a position priced at zero brings nothing back.
                    ("unwind_for_exit", "InvalidAmount", 314) => {
                        let pos = int(&s["pos"]) as usize;
                        now.receipts[pos] * now.prices[pos] / 1_000_000_000_000 == 0
                    }
                    // The intent's amount is checked before its mandate.
                    ("deposit_from", "HashMismatch", 311) => int(&s["amount"]) <= 0,
                    _ => false,
                };
                if !order && !allowed(op, error).contains(&c) {
                    return fail(format!(
                        "refused for another reason: model {error}, vault {c}"
                    ));
                }
                if now != prev {
                    return fail(format!("a refused call changed state: {prev:?} -> {now:?}"));
                }
            }
            (true, Ok(value)) => {
                t.accepted += 1;
                *t.ops.entry(op.to_string()).or_default() += 1;
                let expect = int(&s["value"]);
                let returns = matches!(
                    op,
                    "deposit"
                        | "deposit_from"
                        | "request_redeem"
                        | "execute_redeem"
                        | "release_excess"
                        | "unwind_for_exit"
                        | "exit"
                );
                if returns && value != expect {
                    return fail(format!("returned {value}, model {expect}"));
                }
                let a = &s["after"];
                let mut diff = std::vec::Vec::new();
                let mut same = |name: &str, contract: &[i128], model: &Value| {
                    // Older vector files have no `wallets`.
                    if !model.is_null() {
                        let model = if model.is_array() {
                            ints(model)
                        } else {
                            std::vec![int(model)]
                        };
                        if contract != model.as_slice() {
                            diff.push(format!("{name}: vault {contract:?} model {model:?}"));
                        }
                    }
                };
                same("idle", &[now.idle], &a["idle"]);
                same("nav", &[now.nav], &a["nav"]);
                same("totalShares", &[now.total], &a["totalShares"]);
                same("earmarked", &[now.earmarked], &a["earmarked"]);
                same("shares", &now.shares, &a["shares"]);
                same("wallets", &now.wallets, &a["wallets"]);
                same("receipts", &now.receipts, &a["receipts"]);
                same("prices", &now.prices, &a["prices"]);
                same("claims", &now.claims, &a["claims"]);
                if int(&a["now"]) as u64 != w.h.env.ledger().timestamp() {
                    diff.push("clock".into());
                }
                if !diff.is_empty() {
                    return fail(diff.join("; "));
                }
                if let Err(what) = w.invariants(s, value, &prev, &now, minted, dev) {
                    return fail(what);
                }
            }
        }
        prev = now;
    }
    // Vectors end with everyone leaving.
    Ok(())
}

/// The first divergence of each sequence, with numbers and the step removed.
fn kinds(failures: &[Value]) -> BTreeMap<String, u64> {
    let mut all = BTreeMap::new();
    for f in failures {
        let what = f["what"].as_str().unwrap().split("; ").next().unwrap();
        let op = what.split(':').next().unwrap();
        let kind = if what.contains("returned") && what.contains("model refused") {
            "model refused, vault accepted"
        } else if what.contains("returned") {
            "another return value"
        } else if what.contains("model accepted") {
            "model accepted, vault refused"
        } else if what.contains("another reason") {
            "refused for another reason"
        } else {
            "another state"
        };
        *all.entry(format!("{op}: {kind}")).or_default() += 1;
    }
    all
}

#[test]
#[ignore = "needs the released WASM in SYNC_WASM_DIR"]
fn p15_t02_model_vectors_replay_on_released_vault() {
    let (code, hashes) = wasm();
    let path = std::env::var("REPLAY_VECTORS").unwrap_or_else(|_| {
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/model/accounting/vectors.json"
        )
        .into()
    });
    let vectors: std::vec::Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let mut t = Tally {
        steps: 0,
        accepted: 0,
        refused: 0,
        ops: BTreeMap::new(),
        refusals: BTreeMap::new(),
    };
    let mut failures = std::vec::Vec::new();
    let (mut seeds, mut members) = (std::vec::Vec::new(), BTreeMap::<i64, u64>::new());
    let mut left_nothing = 0u64;
    for v in &vectors {
        seeds.push(int(&v["seed"]) as i64);
        *members
            .entry(int(&v["config"]["members"]) as i64)
            .or_default() += 1;
        match replay(v, &code, &mut t) {
            Ok(()) => left_nothing += 1,
            Err((step, what)) => failures.push(json!({"seed": v["seed"], "members": v["config"]["members"], "step": step, "what": what})),
        }
    }
    let result = json!({
        "test": "P15-T02 model vectors replayed on the vault",
        "class": "LOCAL_UNIT",
        "why_local_unit": "released Sync WASM in the local host, but both positions are the FixtureVenue double",
        "source_commit": std::env::var("REPLAY_SOURCE").ok(),
        "wasm_sha256": hashes,
        "released_wasm": RELEASE.iter().all(|(n, h)| hashes[n] == *h),
        "vectors": path.rsplit('/').next(),
        "sequences": vectors.len(),
        "sequences_matching_to_the_end": left_nothing,
        "sequences_by_members": members,
        "seeds": { "min": seeds.iter().min(), "max": seeds.iter().max(), "list": if seeds.len() <= 400 { Some(&seeds) } else { None } },
        "steps_compared": t.steps,
        "accepted": t.accepted,
        "refused_and_state_unchanged": t.refused,
        "accepted_by_operation": t.ops,
        "refusals_model_error_to_contract_code": t.refusals,
        "diverged": failures.len(),
        "first_divergence_kinds": kinds(&failures),
        "first_divergences": failures.iter().take(40).collect::<std::vec::Vec<_>>(),
    });
    if let Ok(out) = std::env::var("REPLAY_OUT") {
        std::fs::write(out, serde_json::to_string_pretty(&result).unwrap() + "\n").unwrap();
    }
    println!("{}", serde_json::to_string_pretty(&result).unwrap());
    assert!(failures.is_empty(), "{} sequences diverged", failures.len());
}
