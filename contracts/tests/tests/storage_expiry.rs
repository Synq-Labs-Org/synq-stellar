//! P15-T04, vault entries: what happens once the storage of the vault, mandate, authority and receiver has
//! outlived its TTL.
//!
//! Evidence class LOCAL_UNIT: released WASM in the local host with testnet's TTL settings (read 2026-12-23,
//! `evidence/P15/storage/testnet-settings.json`); the pool and venue are `FixturePool` and `FixtureVenue`;
//! authorization is mocked. The test host restores an expired persistent entry by itself when a call reads
//! it. The network only does so for entries the transaction lists for restoration, charges for it, and
//! otherwise refuses the transaction before the contract runs; none of that is exercised here.
//!
//! `SYNC_WASM_DIR=<released wasm> cargo test -p sync-tests --test main storage_expiry -- --ignored`
//! `EXPIRY_OUT` writes the result as JSON, `EXPIRY_SOURCE` the source commit recorded in it.

use std::collections::BTreeMap;

use serde_json::json;
use soroban_sdk::testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::xdr::{
    ContractDataDurability, InvokeContractArgs, LedgerEntryData, LedgerKey, ScAddress, ScVal,
    SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
    SorobanAuthorizedInvocation, SorobanCredentials,
};
use soroban_sdk::{
    contract, contractimpl, vec, Address, BytesN, Env, IntoVal, InvokeError, Symbol, TryFromVal,
    Val, Vec,
};
use sync_common::{action, Intent, NavQuote, PoolRule, Ticket};
use sync_tests::venue_fixture::deploy;
use sync_tests::*;

const RECEIVER_SHA: &str = "babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf";
/// Testnet `state_archival`: minimum persistent and temporary TTL and the maximum, in ledgers.
const MIN_PERSISTENT: u32 = 120_960;
const MIN_TEMP: u32 = 720;
const MAX_TTL: u32 = 3_110_400;
const FAR: u64 = 1 << 40;

#[derive(Clone)]
struct Call {
    who: Option<Address>,
    to: Address,
    f: &'static str,
    args: Vec<Val>,
    /// A token transfer of `amount` from the signer to the vault nested under the call.
    pays: Option<i128>,
}

struct W {
    h: H,
    receiver: Address,
    venue: Address,
    reserve: Address,
}

impl W {
    fn e(&self) -> &Env {
        &self.h.env
    }

    fn call(&self, who: Option<&Address>, to: &Address, f: &'static str, args: Vec<Val>) -> Call {
        Call {
            who: who.cloned(),
            to: to.clone(),
            f,
            args,
            pays: None,
        }
    }

    /// Runs the call with exactly the signer's authorization. `Err` carries the contract error code.
    fn run(&self, c: &Call) -> Result<Val, u32> {
        let e = self.e();
        let pay;
        let subs: &[MockAuthInvoke] = match (c.pays, &c.who) {
            (Some(amount), Some(who)) => {
                pay = [MockAuthInvoke {
                    contract: &self.h.asset,
                    fn_name: "transfer",
                    args: (who.clone(), self.h.vault.clone(), amount).into_val(e),
                    sub_invokes: &[],
                }];
                &pay
            }
            _ => &[],
        };
        match &c.who {
            Some(who) => e.mock_auths(&[MockAuth {
                address: who,
                invoke: &MockAuthInvoke {
                    contract: &c.to,
                    fn_name: c.f,
                    args: c.args.clone(),
                    sub_invokes: subs,
                },
            }]),
            None => e.set_auths(&[]),
        }
        match e.try_invoke_contract::<Val, InvokeError>(&c.to, &Symbol::new(e, c.f), c.args.clone())
        {
            Ok(Ok(v)) => Ok(v),
            Err(Ok(InvokeError::Contract(code))) | Err(Err(InvokeError::Contract(code))) => {
                Err(code)
            }
            other => panic!("{}: {other:?}", c.f),
        }
    }

    fn ok<T: TryFromVal<Env, Val>>(&self, c: &Call) -> T {
        let v = self
            .run(c)
            .unwrap_or_else(|code| panic!("{}: error {code}", c.f));
        T::try_from_val(self.e(), &v).ok().unwrap()
    }

    /// Runs the call and says, by kind, which expired entries it brought back: on the network, the ones a
    /// transaction making this call would have to list for restoration.
    fn run_restoring(&self, c: &Call) -> (Result<Val, u32>, BTreeMap<std::string::String, u32>) {
        let before = self.entries();
        let now = self.e().ledger().sequence();
        let result = self.run(c);
        let after = self.entries();
        let mut kinds = BTreeMap::new();
        for (key, (kind, _, live)) in before {
            if live < now && after.get(&key).is_some_and(|a| a.2 >= now) {
                *kinds.entry(kind).or_default() += 1;
            }
        }
        (result, kinds)
    }

    fn owner(&self, id: &ScAddress) -> &'static str {
        let is = |a: &Address| &ScAddress::from(a) == id;
        match () {
            _ if is(&self.h.vault) => "vault",
            _ if is(&self.h.mandate) => "mandate",
            _ if is(&self.h.authority) => "authority",
            _ if is(&self.receiver) => "receiver",
            _ if is(&self.h.asset) => "token",
            _ => "fixture",
        }
    }

    fn kind(&self, key: &LedgerKey) -> String {
        match key {
            LedgerKey::ContractCode(_) => "code".into(),
            LedgerKey::ContractData(d) => {
                let name = match &d.key {
                    ScVal::LedgerKeyContractInstance => "instance".into(),
                    ScVal::Vec(Some(v)) => match v.first() {
                        Some(ScVal::Symbol(s)) => s.to_utf8_string_lossy(),
                        _ => "other".into(),
                    },
                    ScVal::Symbol(s) => s.to_utf8_string_lossy(),
                    ScVal::LedgerKeyNonce(_) => "signature nonce".into(),
                    _ => "other".into(),
                };
                let temp = if d.durability == ContractDataDurability::Temporary {
                    " (temporary)"
                } else {
                    ""
                };
                format!("{}.{name}{temp}", self.owner(&d.contract))
            }
            other => format!("{:?}", other.discriminant()),
        }
    }

    /// Every contract entry and code entry: key to (value, live_until). Reading it restores nothing.
    fn entries(
        &self,
    ) -> BTreeMap<std::string::String, (std::string::String, std::string::String, u32)> {
        self.e()
            .to_ledger_snapshot()
            .ledger_entries
            .iter()
            .filter_map(|(key, (entry, live))| {
                let value = match &entry.data {
                    LedgerEntryData::ContractData(d) => format!("{:?}", d.val),
                    LedgerEntryData::ContractCode(_) => "code".into(),
                    _ => return None,
                };
                Some((format!("{key:?}"), (self.kind(key), value, live.unwrap())))
            })
            .collect()
    }

    /// Entries of the four Sync contracts and the token, with code, by kind: how many, and how many have
    /// outlived their TTL.
    fn expiry(&self) -> BTreeMap<std::string::String, (u32, u32)> {
        let now = self.e().ledger().sequence();
        let mut all = BTreeMap::<std::string::String, (u32, u32)>::new();
        for (kind, _, live) in self.entries().into_values() {
            if !kind.starts_with("fixture.") && !kind.ends_with("(temporary)") {
                let c = all.entry(kind).or_default();
                c.0 += 1;
                c.1 += u32::from(live < now);
            }
        }
        all
    }

    fn tokens(&self) -> i128 {
        let h = &self.h;
        h.members
            .iter()
            .chain([
                &h.vault,
                &h.pool,
                &self.venue,
                &self.reserve,
                &self.receiver,
            ])
            .map(|a| h.balance(a))
            .sum()
    }
}

fn released() -> (
    std::vec::Vec<std::vec::Vec<u8>>,
    BTreeMap<std::string::String, std::string::String>,
) {
    let (mut code, hashes) = super::accounting_replay::wasm();
    let dir = std::env::var("SYNC_WASM_DIR").unwrap();
    let receiver = std::fs::read(format!("{dir}/sync_deposit_receiver.wasm")).unwrap();
    let e = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let hash: std::string::String = e
        .crypto()
        .sha256(&soroban_sdk::Bytes::from_slice(&e, &receiver))
        .to_array()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(hash, RECEIVER_SHA);
    code.push(receiver);
    let mut all: BTreeMap<_, _> = hashes
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
    all.insert("sync_deposit_receiver".into(), hash);
    (code, all)
}

fn world(code: &[std::vec::Vec<u8>], intent_id: &[u8; 32]) -> W {
    let h = H::with(Opts {
        members: 2,
        activate: false,
        ..Opts::default()
    });
    let e = h.env.clone();
    e.cost_estimate().budget().reset_unlimited();
    e.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = MIN_PERSISTENT;
        l.min_temp_entry_ttl = MIN_TEMP;
        l.max_entry_ttl = MAX_TTL;
    });
    let mut founders = Vec::new(&e);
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
            MIN_FIRST,
        ),
    );
    let venue = deploy(&e, &h.vault, &h.asset);
    let reserve = sync_tests::venue_fixture::FixtureVenueClient::new(&e, &venue).reserve();
    e.mock_all_auths();
    StellarAssetClient::new(&e, &h.asset).mint(&reserve, &(1_000 * UNIT));
    e.set_auths(&[]);
    let receiver = e.register(
        code[3].as_slice(),
        (
            h.vault.clone(),
            h.asset.clone(),
            BytesN::from_array(&e, intent_id),
            h.members[0].clone(),
            Address::generate(&e),
        ),
    );
    W {
        h,
        receiver,
        venue,
        reserve,
    }
}

/// Moves time past every TTL the contracts set (120 days).
fn expire(e: &Env) {
    let ledgers = sync_common::TTL_EXTEND_TO + 1;
    e.ledger().with_mut(|l| {
        l.sequence_number += ledgers;
        l.timestamp += u64::from(ledgers) * 5;
    });
}

/// A group with something in every kind of entry, with every call to be made afterwards already built, so
/// that building one reads nothing once time has passed.
struct Scenario {
    w: W,
    /// Calls that must be refused, with the error.
    refused: std::vec::Vec<(&'static str, Call, u32)>,
    from_b: Call,
    new_deposit: Call,
    cancel_pending: Call,
    exit_venue: Call,
    pending: u64,
    before: serde_json::Value,
    total: i128,
}

fn state(w: &W, pending: u64, root: u64, child: u64) -> serde_json::Value {
    let h = &w.h;
    let (m0, m1) = (&h.members[0], &h.members[1]);
    let mut v = h.val();
    v.ledger = 0;
    json!({
        "valuation": format!("{v:?}"),
        "shares": [h.v().shares(m0).to_string(), h.v().shares(m1).to_string()],
        "locked": [h.v().locked(m0).to_string(), h.v().locked(m1).to_string()],
        "pending_request": format!("{:?}", h.v().request(&pending)),
        "leases": [format!("{:?}", h.a().lease(&root)), format!("{:?}", h.a().lease(&child))],
        "mandate": format!("{:?}", h.m().active()),
        "venue": format!("{:?}", h.v().venue_position(&w.venue)),
        "tokens": w.tokens().to_string(),
    })
}

fn scenario(code: &[std::vec::Vec<u8>]) -> Scenario {
    let intent_a = [0xA1u8; 32];
    let w = world(code, &intent_a);
    let h = &w.h;
    let e = w.e().clone();
    let (m0, m1, agent) = (h.members[0].clone(), h.members[1].clone(), h.agent.clone());

    // ---- a mandate with two members, every expiry far away ----
    let mut params = h.params(1);
    let mut targets = [h.pool.clone(), w.venue.clone()];
    targets.sort();
    let mut rules = Vec::new(&e);
    for p in targets {
        rules.push_back(PoolRule {
            wasm_hash: h.wasm_hash(&p),
            pool: p,
            max_exposure_bps: 9_000,
        });
    }
    params.pools = rules;
    params.period_secs = FAR;
    params.max_period_spend = 140 * UNIT;
    params.agent_expires_at = FAR;
    params.expires_at = FAR;
    params.approval_deadline = FAR;
    let hash = h.activate(&params);
    let root = h.open_root();

    // ---- deposits, one by key and two by intent ----
    let quote = |w: &W| -> NavQuote { w.h.quote() };
    let key = BytesN::from_array(&e, &[0x22; 32]);
    let deposit = |w: &W, member: &Address, key: &BytesN<32>, amount: i128, q: NavQuote| Call {
        who: Some(member.clone()),
        to: w.h.vault.clone(),
        f: "deposit",
        args: (
            member.clone(),
            amount,
            0i128,
            key.clone(),
            hash.clone(),
            FAR,
            q,
        )
            .into_val(&w.h.env),
        pays: Some(amount),
    };
    let first = deposit(&w, &m0, &key, 100 * UNIT, quote(&w));
    w.ok::<i128>(&first);
    w.ok::<i128>(&deposit(
        &w,
        &m1,
        &BytesN::from_array(&e, &[0x23; 32]),
        60 * UNIT,
        quote(&w),
    ));

    let intent = |id: [u8; 32], receiver: &Address| Intent {
        id: BytesN::from_array(&e, &id),
        member: m0.clone(),
        receiver: receiver.clone(),
        max_amount: 5 * UNIT,
        min_shares: MIN_MINT,
        mandate_hash: hash.clone(),
        expires_at: FAR,
    };
    let register_a = w.call(
        Some(&m0),
        &h.vault,
        "register_intent",
        (intent(intent_a, &w.receiver),).into_val(&e),
    );
    w.run(&register_a).unwrap();
    h.donate(&m0, &w.receiver, 5 * UNIT);
    let finalize = w.call(None, &w.receiver, "finalize", vec![&e]);
    w.ok::<i128>(&finalize);
    // A second intent stays unused; its receiver is the member itself.
    let intent_b = BytesN::from_array(&e, &[0xB2; 32]);
    w.run(&w.call(
        Some(&m0),
        &h.vault,
        "register_intent",
        (intent([0xB2; 32], &m0),).into_val(&e),
    ))
    .unwrap();
    let from_b = Call {
        who: Some(m0.clone()),
        to: h.vault.clone(),
        f: "deposit_from",
        args: (m0.clone(), intent_b.clone(), 5 * UNIT).into_val(&e),
        pays: Some(5 * UNIT),
    };

    // ---- leases: a child with a small budget, another opened and closed ----
    let mut pools = Vec::new(&e);
    pools.push_back(h.pool.clone());
    let child_holder = Address::generate(&e);
    let child: u64 = h
        .try_child(
            &agent,
            root,
            &child_holder,
            action::SUPPLY,
            &pools,
            5 * UNIT,
            5 * UNIT,
            FAR,
        )
        .unwrap()
        .unwrap();
    let spare: u64 = h
        .try_child(
            &agent,
            root,
            &child_holder,
            action::SUPPLY,
            &pools,
            UNIT,
            UNIT,
            FAR,
        )
        .unwrap()
        .unwrap();
    let close = w.call(
        Some(&agent),
        &h.authority,
        "close",
        (agent.clone(), spare).into_val(&e),
    );
    w.run(&close).unwrap();

    // ---- agent actions: nonces, period use, a pool and a venue position ----
    let ticket = |lease: u64, holder: &Address, act: u32, to: &Address, amount: i128, nonce: u8| {
        let mut t: Ticket = h.ticket(lease, act, amount);
        t.agent = holder.clone();
        t.pool = to.clone();
        t.deadline = FAR;
        t.nonce = BytesN::from_array(&e, &[nonce; 32]);
        t
    };
    let exec = |t: &Ticket| {
        w.call(
            Some(&t.agent),
            &h.vault,
            "execute",
            (t.clone(),).into_val(&e),
        )
    };
    let supply = exec(&ticket(
        root,
        &agent,
        action::SUPPLY,
        &h.pool,
        130 * UNIT,
        1,
    ));
    w.ok::<i128>(&supply);
    w.ok::<i128>(&exec(&ticket(
        root,
        &agent,
        action::ENTER,
        &w.venue,
        5 * UNIT,
        2,
    )));
    let child_supply = exec(&ticket(
        child,
        &child_holder,
        action::SUPPLY,
        &h.pool,
        5 * UNIT,
        3,
    ));
    w.ok::<i128>(&child_supply);

    // ---- exits: one paid, one left pending with cash earmarked ----
    let request = |m: &Address, shares: i128| {
        w.call(
            Some(m),
            &h.vault,
            "request_redeem",
            (m.clone(), shares, 0i128, e.ledger().timestamp() + 1_000).into_val(&e),
        )
    };
    let paid: u64 = w.ok(&request(&m1, 10 * UNIT));
    let redeem_paid = w.call(None, &h.vault, "execute_redeem", (paid,).into_val(&e));
    w.ok::<i128>(&redeem_paid);
    let pending: u64 = w.ok(&request(&m1, 50 * UNIT));
    let locked = 50 * UNIT;
    w.ok::<i128>(&w.call(
        Some(&m1),
        &h.vault,
        "unwind_for_exit",
        (m1.clone(), pending, h.pool.clone()).into_val(&e),
    ));
    let earmarked = h.v().request(&pending).unwrap().earmarked;
    assert!(earmarked > 0);

    // ---- an open proposal with one approval ----
    let mut next = params.clone();
    next.version = 2;
    let proposal = h.propose(&m0, &next);
    h.approve(&m0, &proposal);

    let before = state(&w, pending, root, child);
    let total = w.tokens();
    let last = h.val();
    let shares_m1 = h.v().shares(&m1);
    assert!(w.expiry().values().all(|(_, expired)| *expired == 0));

    // What the ledger will read once time has passed.
    let ahead = u64::from(sync_common::TTL_EXTEND_TO + 1);
    let later = e.ledger().timestamp() + ahead * 5 + 1_000;
    // A fresh quote: the refusal under test must be the used key, not a stale quote.
    let fresh = NavQuote {
        ledger: e.ledger().sequence() + sync_common::TTL_EXTEND_TO + 1,
        total_shares: last.total_shares,
        liabilities: last.debt,
    };
    let lock = w.call(
        Some(&m1),
        &h.vault,
        "request_redeem",
        (m1.clone(), shares_m1 - locked + 1, 0i128, later).into_val(&e),
    );
    let refused: std::vec::Vec<(&'static str, Call, u32)> = std::vec![
        (
            "deposit key used again",
            deposit(&w, &m0, &key, 100 * UNIT, fresh.clone()),
            307
        ),
        (
            "spent intent used by its receiver again",
            w.call(None, &w.receiver, "finalize", vec![&e]),
            401
        ),
        ("register a spent intent id again", register_a.clone(), 317),
        ("root agent nonce replayed", supply.clone(), 218),
        ("child agent nonce replayed", child_supply.clone(), 218),
        (
            "child lease budget already spent",
            exec(&ticket(
                child,
                &child_holder,
                action::SUPPLY,
                &h.pool,
                UNIT,
                4
            )),
            211
        ),
        (
            "period cap already used",
            exec(&ticket(root, &agent, action::SUPPLY, &h.pool, UNIT, 5)),
            222
        ),
        (
            "second root lease for the epoch",
            w.call(
                Some(&agent),
                &h.authority,
                "open_root",
                (agent.clone(),).into_val(&e)
            ),
            206
        ),
        ("close a closed lease again", close.clone(), 213),
        (
            "approve a proposal twice",
            w.call(
                Some(&m0),
                &h.mandate,
                "approve",
                (m0.clone(), proposal.clone()).into_val(&e)
            ),
            110
        ),
        (
            "activate without every approval",
            w.call(
                None,
                &h.mandate,
                "activate",
                (proposal.clone(),).into_val(&e)
            ),
            111
        ),
        (
            "reuse a proposal version",
            w.call(
                Some(&m0),
                &h.mandate,
                "propose",
                (m0.clone(), next.clone()).into_val(&e)
            ),
            103
        ),
        ("pay a paid request again", redeem_paid.clone(), 322),
        (
            "pay a request past its deadline",
            w.call(None, &h.vault, "execute_redeem", (pending,).into_val(&e)),
            308
        ),
        ("lock shares already locked", lock, 321),
    ];
    let cancel_pending = w.call(
        None,
        &h.vault,
        "cancel_redeem",
        (m1.clone(), pending).into_val(&e),
    );
    let new_deposit = deposit(
        &w,
        &m1,
        &BytesN::from_array(&e, &[0x24; 32]),
        10 * UNIT,
        fresh.clone(),
    );
    let exit_venue = exec(&ticket(root, &agent, action::EXIT, &w.venue, 5 * UNIT, 6));

    // ======================== past every TTL ========================
    expire(&e);
    Scenario {
        w,
        refused,
        from_b,
        new_deposit,
        cancel_pending,
        exit_venue,
        pending,
        before,
        total,
    }
}

#[test]
#[ignore = "needs the released WASM in SYNC_WASM_DIR"]
fn p15_t04_vault_entries_after_ttl() {
    let (code, hashes) = released();

    // Everything a stale or repeated call could double. Each runs on its own copy of the lapsed group, so
    // that every one meets entries that are all expired.
    let mut refusals = std::vec::Vec::new();
    let mut lapsed = BTreeMap::new();
    let count = scenario(&code).refused.len();
    for i in 0..count {
        let s = scenario(&code);
        let w = &s.w;
        lapsed = w.expiry();
        for (kind, (n, expired)) in &lapsed {
            assert_eq!(n, expired, "{kind} has not expired");
        }
        let values = |w: &W| -> BTreeMap<std::string::String, std::string::String> {
            w.entries().into_iter().map(|(k, v)| (k, v.1)).collect()
        };
        let archived = values(w);
        let (what, call, expect) = &s.refused[i];
        let (got, restore) = w.run_restoring(call);
        assert_eq!(got.err(), Some(*expect), "{what}");
        assert_eq!(
            values(w),
            archived,
            "{what}: a refused call changed a value"
        );
        refusals.push(json!({ "attempt": what, "call": call.f, "error": expect, "expired_entries_it_read": restore }));
    }

    // Reading everything after the lapse gives what was there before it.
    let s = scenario(&code);
    assert_eq!(
        s.before,
        state(&s.w, s.pending, 1, 2),
        "state differs after restoration"
    );

    // What each call brings back when it is the first one after the lapse.
    let mut first_calls = std::vec::Vec::new();
    type Pick = (&'static str, fn(&Scenario) -> Call);
    let picks: [Pick; 4] = [
        ("deposit with the unused intent", |s| s.from_b.clone()),
        ("new deposit with a new key", |s| s.new_deposit.clone()),
        ("cancel the expired request", |s| s.cancel_pending.clone()),
        ("agent exits the venue", |s| s.exit_venue.clone()),
    ];
    for (what, pick) in picks {
        let s = scenario(&code);
        let call = pick(&s);
        let (got, restored) = s.w.run_restoring(&call);
        assert!(got.is_ok(), "{what}: {got:?}");
        first_calls
            .push(json!({ "what": what, "call": call.f, "expired_entries_restored": restored }));
    }

    // Then one group is used until everyone has left.
    let s = scenario(&code);
    let (w, before, total, pending) = (&s.w, s.before.clone(), s.total, s.pending);
    let h = &w.h;
    let e = w.e().clone();
    let (m0, m1) = (h.members[0].clone(), h.members[1].clone());
    let mut accepted = std::vec::Vec::new();
    let mut go = |what: &str, call: &Call| -> Val {
        let v = w.run(call).unwrap_or_else(|c| panic!("{what}: {c}"));
        accepted.push(json!({ "call": call.f, "what": what }));
        v
    };
    go(
        "read the valuation",
        &w.call(None, &h.vault, "valuation", vec![&e]),
    );

    // The unused intent still works, once.
    let shares_before = h.v().shares(&m0);
    let minted = i128::try_from_val(&e, &go("use the unused intent", &s.from_b)).unwrap();
    assert_eq!(h.v().shares(&m0), shares_before + minted);
    assert_eq!(
        w.run(&s.from_b).err(),
        Some(320),
        "the intent was used twice"
    );

    // A new deposit is credited once, at the current price; its key cannot be used again.
    let (shares, total_shares, nav) = (h.v().shares(&m1), h.val().total_shares, h.val().nav);
    let venues = nav - h.val().idle - h.v().position(&h.pool).supply;
    let priced = nav + (venues * 500 + 9_999) / 10_000;
    let minted = i128::try_from_val(&e, &go("new deposit with a new key", &s.new_deposit)).unwrap();
    assert_eq!(minted, 10 * UNIT * total_shares / priced);
    assert_eq!(h.v().shares(&m1), shares + minted);
    assert_eq!(
        w.run(&s.new_deposit).err(),
        Some(307),
        "the deposit was credited twice"
    );

    // The expired request: shares are still locked, anyone may release it, and it pays nothing by itself.
    let m1_cash = h.balance(&m1);
    let m1_shares = h.v().shares(&m1);
    go("anyone cancels the expired request", &s.cancel_pending);
    assert_eq!(
        (h.v().locked(&m1), h.v().shares(&m1), h.balance(&m1)),
        (0, m1_shares, m1_cash)
    );
    assert_eq!(w.run(&s.cancel_pending).err(), Some(322));

    // A new nonce on a risk-reducing action works; the old budget figures stand.
    go("agent exits the venue with a new nonce", &s.exit_venue);

    // Everyone leaves in full.
    for m in [&m0, &m1] {
        let shares = h.v().shares(m);
        let claim = shares * h.val().nav / h.val().total_shares;
        let cash = h.balance(m);
        let id = u64::try_from_val(
            &e,
            &go(
                "request all shares",
                &w.call(
                    Some(m),
                    &h.vault,
                    "request_redeem",
                    (m.clone(), shares, 0i128, e.ledger().timestamp() + 1_000).into_val(&e),
                ),
            ),
        )
        .unwrap();
        assert!(id > pending, "request id reused");
        if h.val().idle < claim {
            go(
                "unwind the pool",
                &w.call(
                    Some(m),
                    &h.vault,
                    "unwind_for_exit",
                    (m.clone(), id, h.pool.clone()).into_val(&e),
                ),
            );
        }
        let execute = w.call(None, &h.vault, "execute_redeem", (id,).into_val(&e));
        let paid = i128::try_from_val(&e, &go("pay the exit", &execute)).unwrap();
        assert_eq!(paid, claim);
        assert_eq!(h.balance(m), cash + paid);
        assert_eq!(w.run(&execute).err(), Some(322), "paid twice");
    }
    assert_eq!(h.val().total_shares, 0);
    assert_eq!(w.tokens(), total, "tokens appeared or vanished");

    // No contract keeps anything in temporary storage.
    let temporary: std::vec::Vec<std::string::String> = w
        .entries()
        .into_values()
        .map(|x| x.0)
        .filter(|k| k.ends_with("(temporary)") && !k.contains("signature nonce"))
        .collect();
    assert!(temporary.is_empty(), "{temporary:?}");

    let result = json!({
        "test": "P15-T04 vault, mandate, authority and receiver entries past their TTL",
        "class": "LOCAL_UNIT",
        "why_local_unit": "released Sync WASM in the local host; FixturePool and FixtureVenue; mocked authorization",
        "source_commit": std::env::var("EXPIRY_SOURCE").ok(),
        "wasm_sha256": hashes,
        "ledger_settings": { "min_persistent_ttl": MIN_PERSISTENT, "min_temporary_ttl": MIN_TEMP, "max_entry_ttl": MAX_TTL, "contract_extends_to": sync_common::TTL_EXTEND_TO },
        "ledgers_advanced": sync_common::TTL_EXTEND_TO + 1,
        "entries_and_expired_by_kind": lapsed,
        "refused_after_expiry_no_value_changed": refusals,
        "first_call_after_expiry": first_calls,
        "accepted_after_expiry": accepted,
        "temporary_entries_of_sync_contracts": 0,
        "state_before_expiry_equals_state_after_restore": true,
        "state": before,
        "test_host_artifact": "The SDK test host's cost metering re-reads the footprint after every top-level call, so entries a refused call read show a minimum TTL afterwards. Values do not change. Each refusal therefore ran on a fresh copy.",
        "host_vs_network": "The host restores any expired persistent entry a call reads, at no fee and with nothing declared. The network needs the transaction to list the entries, charges restore and rent fees, and refuses the transaction otherwise. Eviction, fees, resource limits, footprints and the RestoreFootprint operation are not simulated. RPC simulation was not run.",
    });
    if let Ok(out) = std::env::var("EXPIRY_OUT") {
        std::fs::write(out, serde_json::to_string_pretty(&result).unwrap() + "\n").unwrap();
    }
    println!("{}", serde_json::to_string_pretty(&result).unwrap());
}

// ------------------------------------------------ signature nonces: the host's only temporary entries

/// An account that accepts any signature, so that the host's own nonce and expiry rules are what is tested.
#[contract]
pub struct AnySigner;

#[contractimpl]
impl AnySigner {
    pub fn __check_auth(
        _env: Env,
        _payload: BytesN<32>,
        _signature: Val,
        _contexts: Vec<soroban_sdk::auth::Context>,
    ) {
    }
}

#[test]
#[ignore = "needs the released WASM in SYNC_WASM_DIR"]
fn p15_t04_an_expired_signature_nonce_cannot_be_replayed() {
    let (code, _) = released();
    let w = world(&code, &[0xC3; 32]);
    let h = &w.h;
    let e = w.e().clone();
    let account = e.register(AnySigner, ());
    // The rule is the host's, whatever the contract: a token transfer signed by the account.
    e.mock_all_auths();
    StellarAssetClient::new(&e, &h.asset).mint(&account, &(10 * UNIT));
    e.set_auths(&[]);
    let to = Address::generate(&e);
    let args: Vec<Val> = (account.clone(), to.clone(), UNIT).into_val(&e);
    let until = e.ledger().sequence() + 100;
    let entry = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: ScAddress::from(&account),
            nonce: 4242,
            signature_expiration_ledger: until,
            signature: ScVal::Void,
        }),
        root_invocation: SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: ScAddress::from(&h.asset),
                function_name: "transfer".try_into().unwrap(),
                args: args
                    .iter()
                    .map(|a| ScVal::try_from_val(&e, &a).unwrap())
                    .collect::<std::vec::Vec<_>>()
                    .try_into()
                    .unwrap(),
            }),
            sub_invocations: Default::default(),
        },
    };
    let send = || {
        e.set_auths(core::slice::from_ref(&entry));
        e.try_invoke_contract::<Val, InvokeError>(
            &h.asset,
            &Symbol::new(&e, "transfer"),
            args.clone(),
        )
        .is_ok()
    };
    assert!(send(), "first use");
    assert!(!send(), "replayed while the nonce entry is live");
    // Past the signature's expiry and past the nonce entry's TTL: the entry is gone, the signature too.
    e.ledger()
        .with_mut(|l| l.sequence_number = until + MIN_TEMP + 1);
    assert!(!send(), "replayed after the nonce entry expired");
    assert_eq!(h.balance(&to), UNIT);
}
