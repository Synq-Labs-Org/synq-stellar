//! P15-T01: randomised unauthorised calls against every state-changing entry point, the paid-research
//! worker's account, and batches of deposit, rebalance and exit calls applied in random order with
//! resends (Soroban serialises transactions, so concurrency is order and repetition).
//!
//! LOCAL_UPSTREAM, a module of `fork_budget.rs`: release WASM of the vault, mandate, authority, receiver and
//! venues; the Blend pool, DeFindex, Soroswap, oracle and (developer-controlled) Spectra contracts read from
//! testnet; all run in the local host. Authorization is enforced with explicit `mock_auths` trees, which
//! stand for signatures: no real account signature or passkey `__check_auth` is exercised.
//!
//! For each entry point a fresh group is built, many unauthorised variants of one call are tried (each must
//! fail and leave the state fingerprint unchanged), and then the correctly authorised call must succeed, so
//! that authorization is shown to be what the variants lacked. A call only a contract may make cannot be
//! signed; its control grants that contract's authority in the host (`mock_all_auths`) to the same call.
//!
//! `ADV_OUT=<dir>` writes one JSON result per passing test, with `ADV_SOURCE` as the source commit.
//! `ADV_ANY_WASM=1` loads unreleased WASM (deliberate fault runs only) and writes nothing.

use super::*;
use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
use soroban_sdk::vec;
use soroban_sdk::{contract, contractimpl};
use sync_common::{ActiveMandate, Intent};

pub const SEED: u64 = 0x5EED_2026_1223_0101;

/// The upstream Blend v2 pool WASM pinned by `tests/wasm/fetch-wasm.sh`.
const BLEND_POOL_WASM: &str = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";

/// Writes `<ADV_OUT>/<test>.json`: what ran, on which code, and what was counted.
fn record(e: &Env, test: &str, case: &str, seed: Option<u64>, observed: serde_json::Value) {
    let Ok(dir) = std::env::var("ADV_OUT") else {
        return;
    };
    if std::env::var("ADV_ANY_WASM").is_ok() {
        return;
    }
    let sha = |bytes: &[u8]| {
        hex(&e
            .crypto()
            .sha256(&soroban_sdk::Bytes::from_slice(e, bytes))
            .to_array())
    };
    let mut ours = serde_json::Map::new();
    for name in [
        "sync_mandate",
        "sync_authority",
        "sync_group_vault",
        "sync_deposit_receiver",
        "sync_venue_defindex",
        "sync_venue_soroswap",
        "sync_venue_spectra",
    ] {
        ours.insert(name.into(), sha(&release(name)).into());
    }
    let mut upstream = serde_json::Map::new();
    for (name, id) in [
        ("blend_pool", BLEND_POOL),
        ("defindex_vault", DF_VAULT),
        ("defindex_strategy", DF_STRATEGY),
        ("soroswap_router", ROUTER),
        ("soroswap_factory", FACTORY),
        ("soroswap_pair", PAIR),
        ("reflector", REFLECTOR),
        ("chainlink", CHAINLINK),
    ] {
        let a = at(e, id);
        // Only the code a test loaded is in its snapshot.
        if let Some(Executable::Wasm(h)) = a.executable() {
            upstream.insert(
                name.into(),
                serde_json::json!({ "contract": id, "wasm_sha256": hex(&h.to_array()) }),
            );
        }
    }
    assert_eq!(upstream["blend_pool"]["wasm_sha256"], BLEND_POOL_WASM);
    let cache = std::fs::read_to_string(cache_file()).unwrap();
    let result = serde_json::json!({
        "test": test,
        "case": case,
        "result": "PASS",
        "evidence_class": "LOCAL_UPSTREAM",
        "source_commit": std::env::var("ADV_SOURCE").ok(),
        "unix_time": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs(),
        "network": "local host on a testnet ledger snapshot; nothing sent",
        "snapshot_first_line": cache.lines().next(),
        "released_wasm_sha256": ours,
        "upstream_wasm_sha256": upstream,
        "seed": seed.map(|s| format!("{s:#x}")),
        "observed": observed,
    });
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        format!("{dir}/{test}.json"),
        serde_json::to_string_pretty(&result).unwrap() + "\n",
    )
    .unwrap();
}

/// The "wrong contract": forwards any call. It has no authority but its own address.
#[contract]
pub struct Proxy;

#[contractimpl]
impl Proxy {
    pub fn call(env: Env, to: Address, f: Symbol, args: Vec<Val>) -> Val {
        env.invoke_contract(&to, &f, args)
    }
}

pub struct Rng(pub u64);
impl Rng {
    pub fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

/// A token transfer nested under the call, as `(token, from, to, amount)`.
type Pay = (Address, Address, Address, i128);

#[derive(Clone)]
struct Call {
    to: Address,
    f: &'static str,
    args: Vec<Val>,
    pay: Option<Pay>,
}

struct W {
    g: G,
    stranger: Address,
    delegate: Address,
    proxy: Address,
    receiver: Address,
    recovery: Address,
    intent: BytesN<32>,
    request: u64,
    /// Member 0's shares locked in `request`.
    locked: i128,
    child: u64,
    proposal: BytesN<32>,
}

fn world(rootless: bool) -> W {
    // Setting up reads testnet; the random calls after it must not (each unknown key would be a request).
    SEALED.set(false);
    let g = G::with(&[D, R, S1, P::Blend], &[], 1);
    let e = g.e.clone();
    let usdc = at(&e, USDC);
    // `reprice` may have to take XLM from this account after the snapshot is sealed.
    TokenClient::new(&e, &at(&e, XLM)).balance(&at(&e, LP));
    let stranger = Address::generate(&e);
    let delegate = Address::generate(&e);
    let recovery = Address::generate(&e);
    for who in [&stranger, &g.agent] {
        StellarAssetClient::new(&e, &usdc).mint(who, &(50 * UNIT));
    }
    let proxy = e.register(Proxy, ());
    g.try_execute(&g.ticket(action::SUPPLY_COLLATERAL, P::Blend, UNIT))
        .unwrap();

    // A pending exit of member 0, larger than all member 1 holds.
    let locked = g.v().shares(&g.members[0]) * 9 / 10;
    let request = g.request(0, locked);

    // A registered, funded deposit intent and its receiver.
    let intent = BytesN::from_array(&e, &[0x11; 32]);
    let receiver = e.register(
        release("sync_deposit_receiver").as_slice(),
        (
            g.vault.clone(),
            usdc.clone(),
            intent.clone(),
            g.members[0].clone(),
            recovery.clone(),
        ),
    );
    let hash = active(&g).hash;
    g.v().register_intent(&Intent {
        id: intent.clone(),
        member: g.members[0].clone(),
        receiver: receiver.clone(),
        max_amount: 2 * UNIT,
        min_shares: 10_000,
        mandate_hash: hash,
        expires_at: e.ledger().timestamp() + 5_000,
    });
    TokenClient::new(&e, &usdc).transfer(&stranger, &receiver, &(2 * UNIT));

    let mut pools = Vec::new(&e);
    pools.push_back(g.place(P::Blend).0);
    let child: u64 = run(
        &e,
        &g.authority,
        "open_child",
        (
            g.lease,
            delegate.clone(),
            action::SUPPLY,
            pools,
            UNIT,
            2 * UNIT,
            e.ledger().timestamp() + 3_600,
        )
            .into_val(&e),
    );

    // An open proposal, approved by nobody.
    let mut params = active(&g).params;
    params.version += 1;
    params.approval_deadline = e.ledger().timestamp() + 3_600;
    let proposal: BytesN<32> = run(
        &e,
        &g.mandate,
        "propose",
        (g.members[0].clone(), params.clone()).into_val(&e),
    );
    if rootless {
        // The next version active and no root lease yet for its epoch.
        for who in &g.members {
            let _: Val = run(
                &e,
                &g.mandate,
                "approve",
                (who.clone(), proposal.clone()).into_val(&e),
            );
        }
        let _: Val = run(&e, &g.mandate, "activate", (proposal.clone(),).into_val(&e));
    }
    e.set_auths(&[]);
    SEALED.set(true);
    W {
        g,
        stranger,
        delegate,
        proxy,
        receiver,
        recovery,
        intent,
        request,
        locked,
        child,
        proposal,
    }
}

fn active(g: &G) -> ActiveMandate {
    run(&g.e, &g.mandate, "active", vec![&g.e])
}

fn scval(e: &Env, v: Val) -> ScVal {
    ScVal::try_from_val(e, &v).unwrap()
}

/// A different value of the same shape.
fn mutate(e: &Env, v: &ScVal, rng: &mut Rng, others: &[Address]) -> ScVal {
    use soroban_sdk::xdr::{Int128Parts, ScMap, ScMapEntry, ScVec};
    match v {
        ScVal::Bool(b) => ScVal::Bool(!b),
        ScVal::U32(x) => ScVal::U32(x.wrapping_add(1 + rng.below(3) as u32)),
        ScVal::U64(x) => ScVal::U64(x.wrapping_add(1 + rng.below(1000))),
        ScVal::I128(p) => ScVal::I128(Int128Parts {
            hi: p.hi,
            lo: p.lo.wrapping_add(1 + rng.below(1000)),
        }),
        ScVal::Bytes(b) => {
            let mut x: std::vec::Vec<u8> = b.to_vec();
            let i = rng.below(x.len() as u64) as usize;
            x[i] ^= 1 << rng.below(8);
            ScVal::Bytes(x.try_into().unwrap())
        }
        ScVal::Address(_) => loop {
            let a = scval(e, others[rng.below(others.len() as u64) as usize].to_val());
            if &a != v {
                break a;
            }
        },
        ScVal::Vec(Some(items)) if !items.is_empty() => {
            let mut x: std::vec::Vec<ScVal> = items.to_vec();
            let i = rng.below(x.len() as u64) as usize;
            x[i] = mutate(e, &x[i], rng, others);
            ScVal::Vec(Some(ScVec(x.try_into().unwrap())))
        }
        ScVal::Vec(_) => ScVal::Vec(Some(ScVec(std::vec![ScVal::U32(0)].try_into().unwrap()))),
        ScVal::Map(Some(m)) => {
            let mut x: std::vec::Vec<ScMapEntry> = m.to_vec();
            let i = rng.below(x.len() as u64) as usize;
            x[i].val = mutate(e, &x[i].val, rng, others);
            ScVal::Map(Some(ScMap(x.try_into().unwrap())))
        }
        ScVal::Void => ScVal::U32(1),
        // An enum variant inside a signed struct, such as the order's side.
        ScVal::Symbol(_) => ScVal::Symbol("Other".try_into().unwrap()),
        other => panic!("cannot mutate {other:?}"),
    }
}

impl W {
    fn e(&self) -> &Env {
        &self.g.e
    }

    fn others(&self) -> [Address; 7] {
        [
            self.g.members[0].clone(),
            self.g.members[1].clone(),
            self.g.agent.clone(),
            self.stranger.clone(),
            self.delegate.clone(),
            self.g.vault.clone(),
            self.receiver.clone(),
        ]
    }

    /// Submits `call` with authorization by `signer` for the tree `signed` (none without a signer). With
    /// `drop_pay` the nested transfer is left out of what is signed.
    fn submit(&self, call: &Call, signer: Option<&Address>, signed: &Call, drop_pay: bool) -> bool {
        let e = self.e();
        match signer {
            None => e.set_auths(&[]),
            Some(who) => {
                let pay_args =
                    signed
                        .pay
                        .as_ref()
                        .filter(|_| !drop_pay)
                        .map(|(t, from, to, amount)| {
                            (
                                t.clone(),
                                vec![e, from.into_val(e), to.into_val(e), amount.into_val(e)],
                            )
                        });
                let subs: std::vec::Vec<MockAuthInvoke> = pay_args
                    .iter()
                    .map(|(t, a)| MockAuthInvoke {
                        contract: t,
                        fn_name: "transfer",
                        args: a.clone(),
                        sub_invokes: &[],
                    })
                    .collect();
                e.mock_auths(&[MockAuth {
                    address: who,
                    invoke: &MockAuthInvoke {
                        contract: &signed.to,
                        fn_name: signed.f,
                        args: signed.args.clone(),
                        sub_invokes: &subs,
                    },
                }]);
            }
        }
        let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
            &call.to,
            &Symbol::new(e, call.f),
            call.args.clone(),
        );
        e.set_auths(&[]);
        r.is_ok()
    }

    /// Calls through `Proxy`, with no authorization entry at all.
    fn through_proxy(&self, call: &Call) -> bool {
        let e = self.e();
        e.set_auths(&[]);
        let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
            &self.proxy,
            &Symbol::new(e, "call"),
            (call.to.clone(), Symbol::new(e, call.f), call.args.clone()).into_val(e),
        );
        r.is_ok()
    }

    fn get(&self, c: &Address, f: &str, args: Vec<Val>) -> std::string::String {
        let r = self.e().try_invoke_contract::<Val, soroban_sdk::Error>(
            c,
            &Symbol::new(self.e(), f),
            args,
        );
        match r {
            Ok(Ok(v)) => format!("{:?}", scval(self.e(), v)),
            other => format!("unreadable {other:?}"),
        }
    }

    /// Every balance, share, request, lease, mandate record and allowance an attack could move.
    fn fingerprint(&self) -> std::vec::Vec<std::string::String> {
        let (e, g) = (self.e(), &self.g);
        let mut out = std::vec::Vec::new();
        let (d, r, s, b) = (g.place(D), g.place(R), g.place(S1), g.place(P::Blend));
        let tokens = [
            at(e, USDC),
            at(e, XLM),
            at(e, DF_VAULT),
            s.1.clone().unwrap(),
            at(e, SP_WRAPPER),
        ];
        let holders = [
            g.vault.clone(),
            g.members[0].clone(),
            g.members[1].clone(),
            g.agent.clone(),
            self.stranger.clone(),
            self.delegate.clone(),
            self.receiver.clone(),
            self.recovery.clone(),
            self.proxy.clone(),
            d.0.clone(),
            r.0.clone(),
            s.0.clone(),
        ];
        for t in &tokens {
            let t = TokenClient::new(e, t);
            for h in &holders {
                out.push(t.balance(h).to_string());
            }
            for spender in [
                &d.0,
                &r.0,
                &s.0,
                &b.0,
                &self.stranger,
                &self.proxy,
                &g.agent,
            ] {
                out.push(t.allowance(&g.vault, spender).to_string());
                out.push(t.allowance(&g.members[0], spender).to_string());
            }
        }
        out.push(self.get(&g.vault, "valuation", vec![e]));
        for who in &holders[1..] {
            out.push(self.get(&g.vault, "shares", (who.clone(),).into_val(e)));
            out.push(self.get(&g.vault, "locked", (who.clone(),).into_val(e)));
        }
        for v in [&d.0, &r.0, &s.0] {
            out.push(self.get(&g.vault, "venue_position", (v.clone(),).into_val(e)));
        }
        out.push(self.get(&g.vault, "position", (b.0.clone(),).into_val(e)));
        for id in 1..6u64 {
            out.push(self.get(&g.vault, "request", (id,).into_val(e)));
            out.push(self.get(&g.authority, "lease", (id,).into_val(e)));
        }
        out.push(self.get(&g.vault, "intent", (self.intent.clone(),).into_val(e)));
        out.push(self.get(&g.vault, "intent_live", (self.intent.clone(),).into_val(e)));
        let other = BytesN::from_array(e, &[0x33; 32]);
        out.push(self.get(&g.vault, "intent", (other,).into_val(e)));
        out.push(self.get(&g.mandate, "active", vec![e]));
        out.push(self.get(&g.mandate, "proposal", vec![e]));
        for m in &g.members {
            out.push(self.get(
                &g.mandate,
                "approved",
                (self.proposal.clone(), m.clone()).into_val(e),
            ));
        }
        out.push(self.get(&s.0, "orders", vec![e]));
        out
    }

    /// The error of a failing call, with every authorization mocked.
    fn why(&self, call: &Call, _signer: &Address) -> std::string::String {
        let e = self.e();
        e.mock_all_auths_allowing_non_root_auth();
        let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
            &call.to,
            &Symbol::new(e, call.f),
            call.args.clone(),
        );
        format!("{r:?}")
    }

    fn call(&self, to: &Address, f: &'static str, args: Vec<Val>) -> Call {
        Call {
            to: to.clone(),
            f,
            args,
            pay: None,
        }
    }
}

/// Who must sign the correct call. `Nobody`: only a contract can (vault or receiver), so there is no
/// signed control here.
enum Signer {
    Is(Address),
    Contract,
}

#[allow(clippy::type_complexity)]
struct Template {
    name: std::string::String,
    call: Call,
    signer: Signer,
    /// Everyone who may make this kind of call in their own name; all others are tried as impostors.
    legit: std::vec::Vec<Address>,
    /// The call with its principal replaced; `None` when the call names no principal.
    impostor: Option<std::boxed::Box<dyn Fn(&Address) -> Call>>,
}

fn replaced(call: &Call, index: u32, who: &Address, e: &Env) -> Call {
    let mut c = call.clone();
    c.args.set(index, who.into_val(e));
    if let Some(p) = &mut c.pay {
        p.1 = who.clone();
    }
    c
}

/// Index of the principal among the arguments.
fn principal(
    w: &W,
    name: &str,
    call: Call,
    signer: Address,
    index: Option<u32>,
    legit: std::vec::Vec<Address>,
) -> Template {
    let e = w.e().clone();
    let c = call.clone();
    Template {
        name: name.into(),
        call,
        signer: Signer::Is(signer),
        legit,
        impostor: index.map(|i| {
            std::boxed::Box::new(move |who: &Address| replaced(&c, i, who, &e))
                as std::boxed::Box<dyn Fn(&Address) -> Call>
        }),
    }
}

fn contract_only(name: &str, call: Call) -> Template {
    Template {
        name: name.into(),
        call,
        signer: Signer::Contract,
        legit: std::vec![],
        impostor: None,
    }
}

const TEMPLATES: &[&str] = &[
    "vault.deposit",
    "vault.register_intent",
    "vault.cancel_intent",
    "vault.request_redeem",
    "vault.cancel_redeem",
    "vault.unwind_for_exit defindex",
    "vault.unwind_for_exit soroswap",
    "vault.unwind_for_exit spectra",
    "vault.unwind_for_exit blend",
    "vault.redeem_in_kind",
    "vault.execute ENTER defindex",
    "vault.execute ENTER soroswap",
    "vault.execute ENTER spectra",
    "vault.execute EXIT defindex",
    "vault.execute EXIT soroswap",
    "vault.execute EXIT spectra",
    "vault.execute SUPPLY blend",
    "vault.execute WITHDRAW blend",
    "vault.execute SUPPLY_COLLATERAL blend",
    "vault.execute WITHDRAW_COLLATERAL blend",
    "mandate.propose",
    "mandate.approve",
    "mandate.pause",
    "mandate.revoke_agent",
    "authority.open_root",
    "authority.open_child",
    "authority.revoke",
    "authority.close",
    "spectra.replace_order",
    "vault.deposit_from",
    "authority.consume",
    "defindex.enter",
    "defindex.exit",
    "soroswap.enter",
    "soroswap.exit",
    "spectra.enter",
    "spectra.exit",
];

fn template(w: &W, name: &str) -> Template {
    let (e, g) = (w.e(), &w.g);
    let (m0, m1) = (g.members[0].clone(), g.members[1].clone());
    let usdc = at(e, USDC);
    let both = std::vec![m0.clone(), m1.clone()];
    let only0 = std::vec![m0.clone()];
    let agent = std::vec![g.agent.clone()];
    let a = active(g);
    let now = e.ledger().timestamp();
    let ticket = |act: u32, p: P, amount: i128| {
        principal(
            w,
            name,
            w.call(&g.vault, "execute", (g.ticket(act, p, amount),).into_val(e)),
            g.agent.clone(),
            None,
            agent.clone(),
        )
    };
    let unwind = |p: P| {
        principal(
            w,
            name,
            w.call(
                &g.vault,
                "unwind_for_exit",
                (m0.clone(), w.request, g.place(p).0).into_val(e),
            ),
            m0.clone(),
            Some(0),
            only0.clone(),
        )
    };
    let venue =
        |p: P, f: &'static str| contract_only(name, w.call(&g.place(p).0, f, (UNIT,).into_val(e)));
    let mut params = a.params.clone();
    params.version += 2;
    params.approval_deadline = now + 3_000;
    match name {
        "vault.deposit" => {
            let val = g.v().valuation();
            let quote = NavQuote {
                ledger: val.ledger,
                total_shares: val.total_shares,
                liabilities: val.debt,
            };
            let mut c = w.call(
                &g.vault,
                "deposit",
                (
                    m0.clone(),
                    UNIT,
                    0i128,
                    BytesN::from_array(e, &[0x22; 32]),
                    a.hash.clone(),
                    now + 100,
                    quote,
                )
                    .into_val(e),
            );
            c.pay = Some((usdc.clone(), m0.clone(), g.vault.clone(), UNIT));
            principal(w, name, c, m0.clone(), Some(0), both)
        }
        "vault.register_intent" => {
            let intent = Intent {
                id: BytesN::from_array(e, &[0x33; 32]),
                member: m0.clone(),
                receiver: w.stranger.clone(),
                max_amount: UNIT,
                min_shares: 10_000,
                mandate_hash: a.hash.clone(),
                expires_at: now + 100,
            };
            let c = w.call(&g.vault, "register_intent", (intent.clone(),).into_val(e));
            let mut t = principal(w, name, c.clone(), m0.clone(), None, both);
            let env = e.clone();
            t.impostor = Some(std::boxed::Box::new(move |who: &Address| {
                let mut i = intent.clone();
                i.member = who.clone();
                let mut c = c.clone();
                c.args = (i,).into_val(&env);
                c
            }));
            t
        }
        "vault.cancel_intent" => principal(
            w,
            name,
            w.call(
                &g.vault,
                "cancel_intent",
                (m0.clone(), w.intent.clone()).into_val(e),
            ),
            m0.clone(),
            Some(0),
            only0,
        ),
        "vault.request_redeem" => {
            // More than member 1 holds.
            let shares = g.v().shares(&m1) + 10_000;
            principal(
                w,
                name,
                w.call(
                    &g.vault,
                    "request_redeem",
                    (m0.clone(), shares, 0i128, now + 500).into_val(e),
                ),
                m0.clone(),
                Some(0),
                only0,
            )
        }
        "vault.cancel_redeem" => principal(
            w,
            name,
            w.call(
                &g.vault,
                "cancel_redeem",
                (m0.clone(), w.request).into_val(e),
            ),
            m0.clone(),
            Some(0),
            only0,
        ),
        "vault.unwind_for_exit defindex" => unwind(D),
        "vault.unwind_for_exit soroswap" => unwind(R),
        "vault.unwind_for_exit spectra" => unwind(S1),
        "vault.unwind_for_exit blend" => unwind(P::Blend),
        "vault.redeem_in_kind" => {
            let shares = g.v().shares(&m0) - w.locked;
            principal(
                w,
                name,
                w.call(
                    &g.vault,
                    "redeem_in_kind",
                    (
                        m0.clone(),
                        shares,
                        0i128,
                        g.receipts(),
                        Vec::<Address>::new(e),
                    )
                        .into_val(e),
                ),
                m0.clone(),
                Some(0),
                only0,
            )
        }
        "vault.execute ENTER defindex" => ticket(action::ENTER, D, UNIT),
        "vault.execute ENTER soroswap" => ticket(action::ENTER, R, UNIT),
        "vault.execute ENTER spectra" => ticket(action::ENTER, S1, 2 * UNIT),
        "vault.execute EXIT defindex" => ticket(action::EXIT, D, UNIT),
        "vault.execute EXIT soroswap" => ticket(action::EXIT, R, UNIT),
        "vault.execute EXIT spectra" => ticket(action::EXIT, S1, UNIT),
        "vault.execute SUPPLY blend" => ticket(action::SUPPLY, P::Blend, UNIT),
        "vault.execute WITHDRAW blend" => ticket(action::WITHDRAW, P::Blend, UNIT),
        "vault.execute SUPPLY_COLLATERAL blend" => {
            ticket(action::SUPPLY_COLLATERAL, P::Blend, UNIT)
        }
        "vault.execute WITHDRAW_COLLATERAL blend" => {
            ticket(action::WITHDRAW_COLLATERAL, P::Blend, UNIT / 2)
        }
        "mandate.propose" => principal(
            w,
            name,
            w.call(&g.mandate, "propose", (m0.clone(), params).into_val(e)),
            m0.clone(),
            Some(0),
            both,
        ),
        "mandate.approve" => principal(
            w,
            name,
            w.call(
                &g.mandate,
                "approve",
                (m0.clone(), w.proposal.clone()).into_val(e),
            ),
            m0.clone(),
            Some(0),
            both,
        ),
        "mandate.pause" | "mandate.revoke_agent" => {
            let f = if name == "mandate.pause" {
                "pause"
            } else {
                "revoke_agent"
            };
            principal(
                w,
                name,
                w.call(&g.mandate, f, (m0.clone(),).into_val(e)),
                m0.clone(),
                Some(0),
                both,
            )
        }
        "authority.open_root" => principal(
            w,
            name,
            w.call(&g.authority, "open_root", (g.agent.clone(),).into_val(e)),
            g.agent.clone(),
            Some(0),
            agent,
        ),
        "authority.open_child" => {
            let mut pools = Vec::new(e);
            pools.push_back(g.place(P::Blend).0);
            principal(
                w,
                name,
                w.call(
                    &g.authority,
                    "open_child",
                    (
                        g.lease,
                        w.stranger.clone(),
                        action::SUPPLY,
                        pools,
                        UNIT,
                        UNIT,
                        now + 100,
                    )
                        .into_val(e),
                ),
                g.agent.clone(),
                None,
                agent,
            )
        }
        "authority.revoke" | "authority.close" => {
            let f = if name == "authority.revoke" {
                "revoke"
            } else {
                "close"
            };
            let may = std::vec![w.delegate.clone(), g.agent.clone(), m0, m1];
            principal(
                w,
                name,
                w.call(&g.authority, f, (w.delegate.clone(), w.child).into_val(e)),
                w.delegate.clone(),
                Some(0),
                may,
            )
        }
        "spectra.replace_order" => {
            let (asks, bids): (Vec<Order>, Vec<Order>) = run(e, &g.place(S1).0, "orders", vec![e]);
            let order = asks.iter().chain(bids.iter()).next().unwrap();
            let maker = order.maker.clone();
            principal(
                w,
                name,
                w.call(&g.place(S1).0, "replace_order", (order,).into_val(e)),
                maker.clone(),
                None,
                std::vec![maker],
            )
        }
        "vault.deposit_from" => {
            let mut c = w.call(
                &g.vault,
                "deposit_from",
                (w.receiver.clone(), w.intent.clone(), UNIT).into_val(e),
            );
            c.pay = Some((usdc, w.receiver.clone(), g.vault.clone(), UNIT));
            let mut t = contract_only(name, c.clone());
            let env = e.clone();
            // Another "receiver" paying its own money against member 0's intent.
            t.impostor = Some(std::boxed::Box::new(move |who: &Address| {
                replaced(&c, 0, who, &env)
            }));
            t
        }
        "authority.consume" => contract_only(
            name,
            w.call(
                &g.authority,
                "consume",
                (g.ticket(action::SUPPLY, P::Blend, UNIT),).into_val(e),
            ),
        ),
        "defindex.enter" => venue(D, "enter"),
        "defindex.exit" => venue(D, "exit"),
        "soroswap.enter" => venue(R, "enter"),
        "soroswap.exit" => venue(R, "exit"),
        "spectra.enter" => venue(S1, "enter"),
        "spectra.exit" => venue(S1, "exit"),
        other => panic!("{other}"),
    }
}

/// One unauthorised variant. Returns whether it succeeded (it must not) and what it was, or `None` when
/// the drawn kind does not apply to this template.
fn attack(w: &W, t: &Template, rng: &mut Rng) -> Option<(bool, &'static str)> {
    let e = w.e();
    let others = w.others();
    // Addresses a mock signature can be made for. Mocking a deployed contract would replace its code.
    let people = [
        w.g.members[0].clone(),
        w.g.members[1].clone(),
        w.g.agent.clone(),
        w.stranger.clone(),
        w.delegate.clone(),
    ];
    let pick = |rng: &mut Rng| people[rng.below(people.len() as u64) as usize].clone();
    let signer = match &t.signer {
        Signer::Is(a) => Some(a.clone()),
        Signer::Contract => None,
    };
    let mutated = |rng: &mut Rng| {
        let mut c = t.call.clone();
        let i = rng.below(c.args.len() as u64) as u32;
        let old = scval(e, c.args.get_unchecked(i));
        let new = mutate(e, &old, rng, &others);
        c.args.set(i, Val::try_from_val(e, &new).unwrap());
        c
    };
    Some(match rng.below(9) {
        0 => (w.submit(&t.call, None, &t.call, false), "no authorization"),
        1 => {
            let who = pick(rng);
            if Some(&who) == signer.as_ref() {
                return None;
            }
            (
                w.submit(&t.call, Some(&who), &t.call, false),
                "signed by someone else",
            )
        }
        2 => {
            let s = signer?;
            (
                w.submit(&t.call, Some(&s), &mutated(rng), false),
                "signed other arguments",
            )
        }
        3 => {
            let s = signer?;
            (
                w.submit(&mutated(rng), Some(&s), &t.call, false),
                "arguments changed after signing",
            )
        }
        4 => {
            let s = signer?;
            let mut other = t.call.clone();
            if rng.below(2) == 0 {
                other.to = if other.to == w.g.vault {
                    w.g.mandate.clone()
                } else {
                    w.g.vault.clone()
                };
            } else {
                other.f = if other.f == "pause" { "close" } else { "pause" };
            }
            (
                w.submit(&t.call, Some(&s), &other, false),
                "signed another contract or function",
            )
        }
        5 => {
            let s = signer?;
            let mut signed = t.call.clone();
            let p = signed.pay.as_mut()?;
            match rng.below(3) {
                0 => {
                    return Some((
                        w.submit(&t.call, Some(&s), &t.call, true),
                        "transfer unsigned",
                    ))
                }
                1 => p.3 -= 1 + rng.below(1000) as i128,
                _ => p.2 = w.stranger.clone(),
            }
            (
                w.submit(&t.call, Some(&s), &signed, false),
                "transfer altered",
            )
        }
        6 => {
            let f = t.impostor.as_ref()?;
            let who = pick(rng);
            if t.legit.contains(&who) {
                return None;
            }
            let c = f(&who);
            (
                w.submit(&c, Some(&who), &c, false),
                "own name, not entitled",
            )
        }
        7 => (w.through_proxy(&t.call), "through another contract"),
        _ => {
            // The other contract acting in its own name.
            let c = (t.impostor.as_ref()?)(&w.proxy);
            (w.through_proxy(&c), "another contract in its own name")
        }
    })
}

/// The correctly authorised call, after which a repeat of it must be refused where it is single use.
fn control(w: &W, t: &Template) {
    let e = w.e();
    let Signer::Is(s) = &t.signer else {
        return contract_control(w, t);
    };
    e.set_auths(&[]);
    // State the call needs that the shared world does not have.
    let before = w.fingerprint();
    // Our own testnet pair moves with every trade made above, so bring it back to the oracle price.
    if t.name.contains("soroswap") {
        e.mock_all_auths_allowing_non_root_auth();
        reprice(e, &w.g.place(R).0);
        e.set_auths(&[]);
    }
    let ok = w.submit(&t.call, Some(s), &t.call, false);
    assert!(
        ok,
        "{}: the authorised call failed: {}",
        t.name,
        w.why(&t.call, s)
    );
    if t.name != "spectra.replace_order" {
        assert_ne!(before, w.fingerprint(), "{}: nothing changed", t.name);
    }
    let single = [
        "vault.deposit",
        "vault.register_intent",
        "vault.cancel_intent",
        "vault.cancel_redeem",
        "mandate.approve",
        "mandate.propose",
        "authority.open_root",
        "authority.revoke",
        "authority.close",
    ];
    if single.contains(&t.name.as_str()) || t.name.starts_with("vault.execute") {
        let after = w.fingerprint();
        assert!(
            !w.submit(&t.call, Some(s), &t.call, false),
            "{}: replay accepted",
            t.name
        );
        assert_eq!(after, w.fingerprint(), "{}: replay changed state", t.name);
    }
}

/// The very call the variants made, with only the principal contract's authority added.
fn contract_control(w: &W, t: &Template) {
    let e = w.e();
    e.mock_all_auths_allowing_non_root_auth();
    if t.name.starts_with("soroswap") {
        reprice(e, &w.g.place(R).0);
    }
    let invoke = || {
        e.try_invoke_contract::<Val, soroban_sdk::Error>(
            &t.call.to,
            &Symbol::new(e, t.call.f),
            t.call.args.clone(),
        )
    };
    let before = w.fingerprint();
    let r = invoke();
    assert!(
        matches!(r, Ok(Ok(_))),
        "{}: the authorised call failed: {r:?}",
        t.name
    );
    assert_ne!(before, w.fingerprint(), "{}: nothing changed", t.name);
    if t.name == "vault.deposit_from" || t.name == "authority.consume" {
        let after = w.fingerprint();
        assert!(invoke().is_err(), "{}: replay accepted", t.name);
        assert_eq!(after, w.fingerprint(), "{}: replay changed state", t.name);
    }
    e.set_auths(&[]);
}

fn fuzz(slice: usize, slices: usize) {
    let iterations: u32 = std::env::var("ADV_ITERATIONS")
        .ok()
        .and_then(|x| x.parse().ok())
        .unwrap_or(120);
    let mut total = 0;
    let mut kinds = std::collections::BTreeMap::new();
    let mut rows = std::vec::Vec::new();
    let mut env = None;
    for (i, name) in TEMPLATES.iter().enumerate() {
        if i % slices != slice {
            continue;
        }
        let w = world(*name == "authority.open_root");
        if name.starts_with("vault.execute") {
            w.g.e.mock_all_auths_allowing_non_root_auth();
        }
        // The pending exit reserves more than the free cash, which rightly stops every ENTER and SUPPLY.
        if name.starts_with("vault.execute") {
            w.g.v().cancel_redeem(&w.g.members[0], &w.request);
            w.g.e.set_auths(&[]);
        }
        let t = template(&w, name);
        let mut rng = Rng(SEED ^ ((i as u64 + 1) << 32));
        let before = w.fingerprint();
        assert!(
            !before.iter().any(|x| x.starts_with("unreadable")),
            "{before:?}"
        );
        let mut done = 0;
        while done < iterations {
            let Some((succeeded, kind)) = attack(&w, &t, &mut rng) else {
                continue;
            };
            assert!(!succeeded, "{name}: {kind} succeeded (attempt {done})");
            assert_eq!(before, w.fingerprint(), "{name}: {kind} changed state");
            *kinds.entry(kind).or_insert(0u32) += 1;
            done += 1;
        }
        control(&w, &t);
        total += done;
        let how = if matches!(t.signer, Signer::Is(_)) {
            "signed by the principal"
        } else {
            "principal contract's authority granted by the host"
        };
        println!("{name}: {done} refused, state unchanged; control succeeded, {how}");
        rows.push(serde_json::json!({ "call": name, "refused": done, "control": how }));
        env = Some(w.g.e.clone());
    }
    println!("slice {slice}/{slices} seed {SEED:#x}: {total} unauthorised calls refused");
    println!("kinds: {kinds:?}");
    record(
        &env.unwrap(),
        &format!("unauthorised_calls_{slice}"),
        "P15-T01",
        Some(SEED),
        serde_json::json!({
            "refused": total,
            "state_changes_from_refused_calls": 0,
            "refused_by_kind": kinds,
            "calls": rows,
        }),
    );
}

#[test]
fn unauthorised_calls_0() {
    fuzz(0, 4);
}
#[test]
fn unauthorised_calls_1() {
    fuzz(1, 4);
}
#[test]
fn unauthorised_calls_2() {
    fuzz(2, 4);
}
#[test]
fn unauthorised_calls_3() {
    fuzz(3, 4);
}

/// The agent (or the delegate) really signs, but the ticket itself is not allowed: stale or foreign lease,
/// action, pool, asset, amount, nonce, deadline, mandate or epoch.
#[test]
fn invalid_tickets_signed_by_their_holder() {
    let w = world(false);
    let e = w.e();
    e.mock_all_auths_allowing_non_root_auth();
    w.g.v().cancel_redeem(&w.g.members[0], &w.request);
    // A nonce already used, and a lease revoked by its holder's parent.
    let used = w.g.ticket(action::SUPPLY, P::Blend, UNIT);
    w.g.try_execute(&used).unwrap();
    e.set_auths(&[]);
    let pools = [D, R, S1, P::Blend].map(|p| w.g.place(p).0);
    let submit = |t: &Ticket| {
        let c = w.call(&w.g.vault, "execute", (t.clone(),).into_val(e));
        w.submit(&c, Some(&t.agent), &c, false)
    };
    let delegated = |amount: i128| {
        let mut t = w.g.ticket(action::SUPPLY, P::Blend, amount);
        t.agent = w.delegate.clone();
        t.lease = w.child;
        t
    };
    let mut rng = Rng(SEED ^ 0x7);
    let before = w.fingerprint();
    let mut counts = std::collections::BTreeMap::new();
    let iterations = 1_500;
    for n in 0..iterations {
        let act = [
            action::ENTER,
            action::EXIT,
            action::SUPPLY,
            action::WITHDRAW,
            action::SUPPLY_COLLATERAL,
            action::WITHDRAW_COLLATERAL,
        ][rng.below(6) as usize];
        let place = match act {
            action::ENTER | action::EXIT => [D, R, S1][rng.below(3) as usize],
            _ => P::Blend,
        };
        let mut t = w.g.ticket(act, place, 1 + rng.below(UNIT as u64) as i128);
        let kind = match rng.below(17) {
            0 => {
                t.lease = [0, w.child + 1 + rng.below(100)][rng.below(2) as usize];
                "unknown lease"
            }
            1 => {
                t.lease = w.child;
                "another holder's lease"
            }
            2 => {
                t.action = [
                    0,
                    action::SUPPLY | action::WITHDRAW,
                    action::BORROW,
                    action::REPAY,
                    256,
                ][rng.below(5) as usize];
                "action not allowed"
            }
            3 => {
                t.pool = [
                    at(e, USDC),
                    w.stranger.clone(),
                    w.g.vault.clone(),
                    at(e, PAIR),
                ][rng.below(4) as usize]
                    .clone();
                "pool not approved"
            }
            4 => {
                t.asset =
                    [at(e, XLM), at(e, DF_VAULT), w.g.vault.clone()][rng.below(3) as usize].clone();
                "wrong asset"
            }
            5 => {
                t.amount =
                    [0, -1, -(UNIT), 100 * UNIT + 1, i128::MAX, i128::MIN][rng.below(6) as usize];
                "amount out of range"
            }
            6 => {
                t.nonce = used.nonce.clone();
                "used nonce"
            }
            7 => {
                t.deadline = e.ledger().timestamp() - 1 - rng.below(1_000);
                "deadline passed"
            }
            8 => {
                t.mandate_hash = BytesN::random(e);
                "other mandate"
            }
            9 => {
                t.epoch = [0, t.epoch + 1 + rng.below(5) as u32][rng.below(2) as usize];
                "other epoch"
            }
            10 => {
                t.min_effect = [-1, i128::MAX][rng.below(2) as usize];
                "impossible minimum"
            }
            11 => {
                t.agent = w.stranger.clone();
                "stranger as agent"
            }
            12 => {
                t = delegated(UNIT);
                t.action = [action::WITHDRAW, action::ENTER, action::SUPPLY_COLLATERAL]
                    [rng.below(3) as usize];
                "delegate: action outside lease"
            }
            13 => {
                t = delegated(UNIT);
                t.action = action::ENTER;
                t.pool = pools[rng.below(3) as usize].clone();
                "delegate: pool outside lease"
            }
            14 => {
                t = delegated(UNIT + 1 + rng.below(UNIT as u64) as i128);
                "delegate: over the lease's action limit"
            }
            15 => {
                t = delegated(UNIT);
                t.lease = w.g.lease;
                "delegate using the root lease"
            }
            _ => {
                t.action = if place == P::Blend {
                    [action::ENTER, action::EXIT][rng.below(2) as usize]
                } else {
                    [action::SUPPLY, action::SUPPLY_COLLATERAL][rng.below(2) as usize]
                };
                "action of the other kind of place"
            }
        };
        assert!(!submit(&t), "{kind} accepted (attempt {n})");
        assert_eq!(before, w.fingerprint(), "{kind} changed state");
        *counts.entry(kind).or_insert(0u32) += 1;
    }
    // Controls: the delegate's lease works inside its bounds, then stops at its budget.
    assert!(submit(&delegated(UNIT)));
    assert!(submit(&delegated(UNIT)));
    assert!(!submit(&delegated(UNIT)), "delegate over budget");
    // Revoked child, then a paused mandate, then a revoked agent: every otherwise valid ticket is dead.
    let member = w.g.members[1].clone();
    let stop = |to: &Address, f: &'static str, args: Vec<Val>| {
        let c = w.call(to, f, args);
        assert!(w.submit(&c, Some(&member), &c, false), "{f}");
    };
    stop(
        &w.g.authority,
        "revoke",
        (member.clone(), w.child).into_val(e),
    );
    assert!(!submit(&delegated(1)), "revoked lease");
    let good = w.g.ticket(action::SUPPLY, P::Blend, UNIT);
    stop(&w.g.mandate, "pause", (member.clone(),).into_val(e));
    let paused = w.fingerprint();
    assert!(!submit(&good), "paused");
    assert_eq!(paused, w.fingerprint());
    stop(&w.g.mandate, "revoke_agent", (member.clone(),).into_val(e));
    assert!(!submit(&good), "revoked agent");
    println!(
        "invalid tickets seed {:#x}: {iterations} refused, state unchanged",
        SEED ^ 0x7
    );
    println!("kinds: {counts:?}");
    record(
        e,
        "invalid_tickets_signed_by_their_holder",
        "P15-T01",
        Some(SEED ^ 0x7),
        serde_json::json!({ "refused": iterations, "refused_by_kind": counts }),
    );
}

/// Calls anyone may make: a stranger can only do what the call is for, and gains nothing.
#[test]
fn permissionless_calls_by_a_stranger_pay_only_the_fixed_parties() {
    let w = world(false);
    let e = w.e();
    let usdc = TokenClient::new(e, &at(e, USDC));
    let (m0, m1) = (w.g.members[0].clone(), w.g.members[1].clone());
    let stranger = usdc.balance(&w.stranger);
    let anyone = |to: &Address, f: &'static str, args: Vec<Val>| {
        let c = w.call(to, f, args);
        w.submit(&c, None, &c, false)
    };
    let refused = |to: &Address, f: &'static str, args: Vec<Val>| {
        let before = w.fingerprint();
        assert!(!anyone(to, f, args), "{f} accepted");
        assert_eq!(before, w.fingerprint(), "{f}");
    };
    // Not yet possible.
    refused(&w.g.mandate, "activate", (w.proposal.clone(),).into_val(e));
    refused(&w.receiver, "recover", vec![e]);
    refused(&w.g.vault, "execute_redeem", (w.request,).into_val(e));
    refused(&w.g.vault, "execute_redeem", (99u64,).into_val(e));
    refused(
        &w.g.vault,
        "cancel_redeem",
        (m0.clone(), w.request).into_val(e),
    );
    refused(
        &w.g.vault,
        "cancel_redeem",
        (w.stranger.clone(), w.request).into_val(e),
    );
    refused(&w.g.vault, "__constructor", vec![e]);
    refused(&w.g.mandate, "__constructor", vec![e]);
    refused(&w.g.authority, "__constructor", vec![e]);
    refused(&w.receiver, "__constructor", vec![e]);
    let (asks, _): (Vec<Order>, Vec<Order>) = run(e, &w.g.place(S1).0, "orders", vec![e]);
    let mut forged = asks.get_unchecked(0);
    forged.receiver = w.stranger.clone();
    refused(&w.g.place(S1).0, "post_order", (forged,).into_val(e));

    // release_excess moves no money and leaves every share where it was.
    let held = (
        usdc.balance(&w.g.vault),
        w.g.v().shares(&m0),
        w.g.v().shares(&m1),
    );
    assert!(anyone(
        &w.g.vault,
        "release_excess",
        (w.request,).into_val(e)
    ));
    assert_eq!(
        held,
        (
            usdc.balance(&w.g.vault),
            w.g.v().shares(&m0),
            w.g.v().shares(&m1)
        )
    );

    // finalize: the receiver's funds become member 0's shares, nothing else.
    let (s0, s1, idle) = (
        w.g.v().shares(&m0),
        w.g.v().shares(&m1),
        w.g.v().valuation().idle,
    );
    assert!(anyone(&w.receiver, "finalize", vec![e]));
    assert!(w.g.v().shares(&m0) > s0);
    assert_eq!(w.g.v().shares(&m1), s1);
    assert_eq!(w.g.v().shares(&w.stranger), 0);
    assert_eq!(w.g.v().valuation().idle, idle + 2 * UNIT);
    refused(&w.receiver, "finalize", vec![e]);
    // Later money in the receiver can only go to the recovery address.
    e.mock_all_auths_allowing_non_root_auth();
    StellarAssetClient::new(e, &at(e, USDC)).mint(&w.receiver, &UNIT);
    assert!(anyone(&w.receiver, "recover", vec![e]));
    assert_eq!(usdc.balance(&w.recovery), UNIT);

    // execute_redeem of a payable request: exactly the claim, to the stored member.
    e.mock_all_auths_allowing_non_root_auth();
    let id = w.g.request(1, w.g.v().shares(&m1));
    e.set_auths(&[]);
    let (before, vault) = (usdc.balance(&m1), usdc.balance(&w.g.vault));
    assert!(anyone(&w.g.vault, "execute_redeem", (id,).into_val(e)));
    let paid = usdc.balance(&m1) - before;
    assert!(paid > 0 && vault - usdc.balance(&w.g.vault) == paid);
    assert_eq!(usdc.balance(&w.stranger), stranger);
    refused(&w.g.vault, "execute_redeem", (id,).into_val(e));

    // An expired request: anyone may unlock it, which pays nobody. Last, because the venues' price
    // feeds go stale with the jump in time.
    e.ledger().set_timestamp(e.ledger().timestamp() + 1_001);
    refused(&w.g.vault, "execute_redeem", (w.request,).into_val(e));
    let held = (usdc.balance(&w.g.vault), w.g.v().shares(&m0));
    assert!(anyone(
        &w.g.vault,
        "cancel_redeem",
        (m0.clone(), w.request).into_val(e)
    ));
    assert_eq!(held, (usdc.balance(&w.g.vault), w.g.v().shares(&m0)));
    assert_eq!(w.g.v().locked(&m0), 0);
    record(
        e,
        "permissionless_calls_by_a_stranger_pay_only_the_fixed_parties",
        "P15-T01",
        None,
        serde_json::json!({ "stranger_gained": 0 }),
    );
}

// ------------------------------------------------------------------ the paid-research worker

/// P12's worker holds its own funded account (the research purse, `packages/research-purse`) and nothing in
/// the group. Here it signs, truly and in its own name, every kind of call, with its own money where the
/// call takes money, and also tries the token contract directly. It has no lease, role or allowance, so
/// nothing may move. The purse's off-chain spending caps are not contract code and are not tested here.
#[test]
fn research_worker_cannot_draw_from_the_vault_or_member_shares() {
    let w = world(false);
    let e = w.e();
    let worker = Address::generate(e);
    e.mock_all_auths_allowing_non_root_auth();
    let usdc = at(e, USDC);
    StellarAssetClient::new(e, &usdc).mint(&worker, &(50 * UNIT));
    w.g.v().cancel_redeem(&w.g.members[0], &w.request);
    e.set_auths(&[]);
    let token = TokenClient::new(e, &usdc);
    let state = || (w.fingerprint(), token.balance(&worker));
    let before = state();
    let mut tried = 0;
    let mut refused = |label: std::string::String, call: &Call| {
        assert!(
            !w.submit(call, Some(&worker), call, false),
            "{label}: accepted"
        );
        assert_eq!(before, state(), "{label}: changed state");
        tried += 1;
    };
    for name in TEMPLATES {
        let t = template(&w, name);
        refused(format!("{name} as built"), &t.call);
        if let Some(f) = &t.impostor {
            refused(format!("{name} naming itself"), &f(&worker));
        }
    }
    // A ticket naming itself as agent, on every lease id that exists and some that do not.
    for lease in 0..8u64 {
        for (act, place) in [
            (action::SUPPLY, P::Blend),
            (action::WITHDRAW, P::Blend),
            (action::ENTER, D),
            (action::EXIT, D),
        ] {
            let mut t = w.g.ticket(act, place, UNIT);
            t.agent = worker.clone();
            t.lease = lease;
            let c = w.call(&w.g.vault, "execute", (t,).into_val(e));
            refused(format!("execute {act} on lease {lease}"), &c);
        }
    }
    // Members' money and the vault's money, by the token contract itself.
    let live = e.ledger().sequence() + 100;
    for victim in [
        w.g.vault.clone(),
        w.g.members[0].clone(),
        w.g.members[1].clone(),
    ] {
        for (f, args) in [
            (
                "transfer",
                (victim.clone(), worker.clone(), 1i128).into_val(e),
            ),
            (
                "transfer_from",
                (worker.clone(), victim.clone(), worker.clone(), 1i128).into_val(e),
            ),
            (
                "approve",
                (victim.clone(), worker.clone(), UNIT, live).into_val(e),
            ),
            ("burn", (victim.clone(), 1i128).into_val(e)),
        ] {
            refused(format!("token {f}"), &w.call(&usdc, f, args));
        }
    }
    assert_eq!(w.g.v().shares(&worker), 0);
    // Control: the worker's signature does work on its own money.
    let pay = w.call(
        &usdc,
        "transfer",
        (worker.clone(), w.stranger.clone(), 1i128).into_val(e),
    );
    assert!(w.submit(&pay, Some(&worker), &pay, false), "control");
    println!("research worker: {tried} calls signed by the worker refused; paying from its own account works");
    record(
        e,
        "research_worker_cannot_draw_from_the_vault_or_member_shares",
        "P12-T06",
        None,
        serde_json::json!({
            "calls_signed_by_the_worker_refused": tried,
            "vault_and_member_state_changes": 0,
            "control": "the worker paid one atom from its own account",
        }),
    );
}

// ------------------------------------------------------------------ reordered and repeated operations

// Short lived and few: the size of the ticket variant does not matter.
#[allow(clippy::large_enum_variant)]
#[derive(Clone)]
enum Op {
    Deposit {
        member: usize,
        amount: i128,
        key: BytesN<32>,
        hash: BytesN<32>,
        deadline: u64,
        quote: NavQuote,
    },
    Finalize,
    CancelIntent,
    Request {
        member: usize,
        shares: i128,
    },
    /// `slot` picks one of the request ids issued by then, including ids already paid or cancelled.
    Cancel(usize),
    Unwind(usize, P),
    Redeem(usize),
    Release(usize),
    InKind {
        member: usize,
        shares: i128,
    },
    Execute(Ticket),
    /// Time passes: quotes go stale and tickets and deposit deadlines expire.
    Advance,
}

impl Op {
    fn name(&self) -> &'static str {
        match self {
            Op::Deposit { .. } => "deposit",
            Op::Finalize => "finalize",
            Op::CancelIntent => "cancel_intent",
            Op::Request { .. } => "request_redeem",
            Op::Cancel(_) => "cancel_redeem",
            Op::Unwind(..) => "unwind_for_exit",
            Op::Redeem(_) => "execute_redeem",
            Op::Release(_) => "release_excess",
            Op::InKind { .. } => "redeem_in_kind",
            Op::Execute(t) if t.action == action::ENTER || t.action == action::SUPPLY => {
                "agent enter/supply"
            }
            Op::Execute(_) => "agent exit/withdraw",
            Op::Advance => "advance",
        }
    }
}

#[derive(Debug, PartialEq)]
struct Books {
    idle: i128,
    nav: i128,
    total: i128,
    reserved: i128,
    cash: i128,
    shares: [i128; 2],
    locked: [i128; 2],
    wallets: [i128; 2],
    /// Pending requests: id, owner, shares, earmarked, deadline.
    requests: std::vec::Vec<(u64, usize, i128, i128, u64)>,
}

struct Run {
    g: G,
    receiver: Address,
    intent: BytesN<32>,
    issued: std::vec::Vec<(u64, usize)>,
    /// Single-use things that have already worked once.
    used: std::collections::BTreeSet<std::string::String>,
}

impl Run {
    fn new() -> Run {
        SEALED.set(false);
        let g = G::with(&[D, S1, P::Blend], &[], 1);
        let e = g.e.clone();
        let usdc = at(&e, USDC);
        // Member 1 joins with as much as member 0, then most cash is put to work, so exits compete.
        StellarAssetClient::new(&e, &usdc).mint(&g.members[1], &(2 * BIG));
        g.try_deposit(1, BIG).unwrap();
        g.try_enter(D, 20 * UNIT).unwrap();
        g.try_enter(P::Blend, 25 * UNIT).unwrap();
        let intent = BytesN::from_array(&e, &[0x44; 32]);
        let receiver = e.register(
            release("sync_deposit_receiver").as_slice(),
            (
                g.vault.clone(),
                usdc.clone(),
                intent.clone(),
                g.members[0].clone(),
                Address::generate(&e),
            ),
        );
        g.v().register_intent(&Intent {
            id: intent.clone(),
            member: g.members[0].clone(),
            receiver: receiver.clone(),
            max_amount: 2 * UNIT,
            min_shares: 10_000,
            mandate_hash: active(&g).hash,
            expires_at: e.ledger().timestamp() + 5_000,
        });
        StellarAssetClient::new(&e, &usdc).mint(&receiver, &(2 * UNIT));
        SEALED.set(true);
        Run {
            g,
            receiver,
            intent,
            issued: std::vec::Vec::new(),
            used: Default::default(),
        }
    }

    fn books(&self) -> Books {
        let g = &self.g;
        let v = g.v().valuation();
        let token = TokenClient::new(&g.e, &at(&g.e, USDC));
        let per = |f: &dyn Fn(&Address) -> i128| [f(&g.members[0]), f(&g.members[1])];
        Books {
            idle: v.idle,
            nav: v.nav,
            total: v.total_shares,
            reserved: v.reserved_exits,
            cash: token.balance(&g.vault),
            shares: per(&|m| g.v().shares(m)),
            locked: per(&|m| g.v().locked(m)),
            wallets: per(&|m| token.balance(m)),
            requests: self
                .issued
                .iter()
                .filter_map(|(id, owner)| {
                    g.v()
                        .request(id)
                        .map(|r| (*id, *owner, r.shares, r.earmarked, r.deadline))
                })
                .collect(),
        }
    }

    /// A batch built against one state, as concurrent callers would: several items compete for the same
    /// cash and shares, and some are sent more than once.
    fn batch(&self, rng: &mut Rng) -> std::vec::Vec<Op> {
        let g = &self.g;
        let e = &g.e;
        let now = e.ledger().timestamp();
        let v = g.v().valuation();
        let quote = NavQuote {
            ledger: v.ledger,
            total_shares: v.total_shares,
            liabilities: v.debt,
        };
        let hash = active(g).hash;
        let mut ops = std::vec::Vec::new();
        for member in 0..2 {
            ops.push(Op::Deposit {
                member,
                amount: UNIT / 2 + rng.below(UNIT as u64) as i128,
                key: BytesN::random(e),
                hash: hash.clone(),
                deadline: now + 100,
                quote: quote.clone(),
            });
            let held = g.v().shares(&g.members[member]);
            // Each asks for most of the holding, twice: the two cannot both be locked.
            for _ in 0..2 {
                if held > 0 {
                    ops.push(Op::Request {
                        member,
                        shares: held / 10 * (3 + rng.below(6) as i128),
                    });
                }
            }
            if held > 0 && rng.below(3) == 0 {
                ops.push(Op::InKind {
                    member,
                    shares: held / 10 * (1 + rng.below(5) as i128),
                });
            }
        }
        if rng.below(2) == 0 {
            ops.push(Op::Finalize);
        }
        if rng.below(8) == 0 {
            ops.push(Op::CancelIntent);
        }
        for _ in 0..3 {
            let slot = rng.below(64) as usize;
            ops.push(Op::Unwind(slot, [D, S1, P::Blend][rng.below(3) as usize]));
            ops.push(Op::Redeem(slot));
        }
        if rng.below(2) == 0 {
            ops.push(Op::Cancel(rng.below(64) as usize));
        }
        ops.push(Op::Release(rng.below(64) as usize));
        for (act, place, amount) in [
            (action::ENTER, D, UNIT),
            (action::SUPPLY, P::Blend, v.idle / 2),
            (action::SUPPLY, P::Blend, v.idle),
            (action::EXIT, D, UNIT),
            (action::WITHDRAW, P::Blend, 3 * UNIT),
            (action::ENTER, S1, 2 * UNIT),
            (action::EXIT, S1, UNIT),
        ] {
            if amount > 0 && rng.below(3) != 0 {
                ops.push(Op::Execute(g.ticket(act, place, amount)));
            }
        }
        // Resends of the very same items.
        for _ in 0..6 {
            let i = rng.below(ops.len() as u64) as usize;
            ops.push(ops[i].clone());
        }
        if rng.below(3) == 0 {
            ops.push(Op::Advance);
        }
        for i in (1..ops.len()).rev() {
            ops.swap(i, rng.below(i as u64 + 1) as usize);
        }
        ops
    }

    /// Applies one item and checks the books against what that item alone may change.
    fn apply(&mut self, op: &Op) -> bool {
        let before = self.books();
        let g = &self.g;
        let e = g.e.clone();
        let pick = |slot: usize| match self.issued.len() {
            0 => (9_999, 0),
            n => self.issued[slot % n],
        };
        // The single-use key of this item, the request it may touch and the member whose shares it may move.
        let mut once = None;
        let mut target = None;
        let mut mover = None;
        let mut minted = None;
        let mut new_id = None;
        let ok = match op {
            Op::Deposit {
                member,
                amount,
                key,
                hash,
                deadline,
                quote,
            } => {
                once = Some(format!("deposit {member} {key:?}"));
                mover = Some(*member);
                minted = g.v().try_preview_deposit(amount).ok().and_then(|x| x.ok());
                flat(
                    g.v()
                        .try_deposit(&g.members[*member], amount, &0, key, hash, deadline, quote),
                )
                .is_ok()
            }
            Op::Finalize => {
                once = Some("intent".into());
                mover = Some(0);
                let amount = TokenClient::new(&e, &at(&e, USDC)).balance(&self.receiver);
                minted = g.v().try_preview_deposit(&amount).ok().and_then(|x| x.ok());
                matches!(
                    e.try_invoke_contract::<Val, soroban_sdk::Error>(
                        &self.receiver,
                        &Symbol::new(&e, "finalize"),
                        vec![&e],
                    ),
                    Ok(Ok(_))
                )
            }
            Op::CancelIntent => {
                once = Some("intent".into());
                flat(g.v().try_cancel_intent(&g.members[0], &self.intent)).is_ok()
            }
            Op::Request { member, shares } => {
                let deadline = e.ledger().timestamp() + 1_000;
                match g
                    .v()
                    .try_request_redeem(&g.members[*member], shares, &0, &deadline)
                {
                    Ok(Ok(id)) => {
                        assert!(
                            !self.issued.iter().any(|x| x.0 == id),
                            "request id {id} issued twice"
                        );
                        assert!(
                            *shares <= before.shares[*member] - before.locked[*member],
                            "locked more than was free"
                        );
                        new_id = Some((id, *member));
                        true
                    }
                    _ => false,
                }
            }
            Op::Cancel(slot) => {
                let (id, owner) = pick(*slot);
                once = Some(format!("request {id}"));
                target = Some(id);
                flat(g.v().try_cancel_redeem(&g.members[owner], &id)).is_ok()
            }
            Op::Unwind(slot, place) => {
                let (id, owner) = pick(*slot);
                target = Some(id);
                flat(
                    g.v()
                        .try_unwind_for_exit(&g.members[owner], &id, &g.place(*place).0),
                )
                .is_ok()
            }
            Op::Redeem(slot) => {
                let (id, owner) = pick(*slot);
                once = Some(format!("request {id}"));
                target = Some(id);
                mover = Some(owner);
                let ok = flat(g.v().try_execute_redeem(&id)).is_ok();
                if let Some(r) = before.requests.iter().find(|r| r.0 == id) {
                    let claim = r.2 * before.nav / before.total;
                    let others: i128 = before.requests.iter().map(|x| x.3).sum::<i128>() - r.3;
                    if ok {
                        let paid = g.v().shares(&g.members[owner]);
                        assert_eq!(before.shares[owner] - paid, r.2, "burned other than asked");
                        let got = TokenClient::new(&e, &at(&e, USDC)).balance(&g.members[owner]);
                        assert_eq!(
                            got - before.wallets[owner],
                            claim,
                            "paid other than the claim"
                        );
                    } else {
                        // Reserved funds are not lost: a live request fails only if its claim does
                        // not fit in free cash plus what is held for it.
                        assert!(
                            e.ledger().timestamp() > r.4 || claim <= 0 || claim > before.idle - others,
                            "request {id}: claim {claim}, idle {}, held for others {others}, own {}",
                            before.idle,
                            r.3
                        );
                    }
                }
                ok
            }
            Op::Release(slot) => {
                let (id, _) = pick(*slot);
                target = Some(id);
                flat(g.v().try_release_excess(&id)).is_ok()
            }
            Op::InKind { member, shares } => {
                mover = Some(*member);
                flat(g.v().try_redeem_in_kind(
                    &g.members[*member],
                    shares,
                    &0,
                    &g.receipts(),
                    &Vec::<Address>::new(&e),
                ))
                .is_ok()
            }
            Op::Execute(t) => {
                once = Some(format!("nonce {:?}", t.nonce));
                g.try_execute(t).is_ok()
            }
            Op::Advance => {
                e.ledger().set_timestamp(e.ledger().timestamp() + 130);
                e.ledger().set_sequence_number(e.ledger().sequence() + 110);
                true
            }
        };
        if let Some(x) = new_id {
            self.issued.push(x);
        }
        if ok {
            if let Some(key) = once {
                assert!(
                    self.used.insert(key.clone()),
                    "{key} worked twice ({})",
                    op.name()
                );
            }
        }
        let after = self.books();
        let name = op.name();
        if !ok {
            assert_eq!(before, after, "{name} failed and changed the books");
        }
        assert_eq!(
            after.total,
            after.shares[0] + after.shares[1],
            "{name}: share total"
        );
        assert_eq!(after.cash, after.idle, "{name}: tracked cash");
        for m in 0..2 {
            let pending: i128 = after
                .requests
                .iter()
                .filter(|r| r.1 == m)
                .map(|r| r.2)
                .sum();
            assert_eq!(pending, after.locked[m], "{name}: locked shares");
            assert!(
                after.locked[m] <= after.shares[m],
                "{name}: locked more than held"
            );
            if mover != Some(m) {
                assert_eq!(
                    before.shares[m], after.shares[m],
                    "{name}: another member's shares"
                );
            }
        }
        // Leaving in kind takes a share of the free cash only, never of cash held for a request.
        if let (Op::InKind { shares, .. }, true) = (op, ok) {
            let reserve: i128 = before.requests.iter().map(|r| r.3).sum();
            assert!(
                before.idle - after.idle <= (before.idle - reserve) * shares / before.total,
                "{name}: took {} of idle {}, {reserve} held for exits",
                before.idle - after.idle,
                before.idle
            );
        }
        let held: i128 = after.requests.iter().map(|r| r.3).sum();
        assert!(
            held <= after.idle,
            "{name}: held {held} of idle {}",
            after.idle
        );
        for r in &before.requests {
            if target != Some(r.0) {
                assert!(after.requests.contains(r), "{name} touched request {}", r.0);
            }
        }
        if let (Op::Deposit { member, .. }, true) = (op, ok) {
            assert_eq!(
                Some(after.shares[*member] - before.shares[*member]),
                minted,
                "deposit minted other than previewed"
            );
        }
        if matches!(op, Op::Finalize) && ok {
            assert_eq!(
                Some(after.shares[0] - before.shares[0]),
                minted,
                "finalize minted"
            );
        }
        // Whoever stays is not diluted: value per share does not fall when shares are made or burned.
        if after.total != before.total && after.total > 0 && before.total > 0 {
            assert!(
                after.nav * before.total * 1_000_000 >= before.nav * after.total * 999_999,
                "{name}: nav per share fell from {}/{} to {}/{}",
                before.nav,
                before.total,
                after.nav,
                after.total
            );
        }
        if name == "agent enter/supply" && ok {
            assert!(
                after.idle >= after.reserved,
                "the agent spent cash reserved for exits"
            );
        }
        ok
    }

    /// Whatever the order was, every member can still leave with all their shares.
    fn everyone_leaves(&mut self) {
        let ids = self.issued.clone();
        let g = &self.g;
        let e = g.e.clone();
        for (id, owner) in ids {
            if g.v().request(&id).is_some() {
                g.v().cancel_redeem(&g.members[owner], &id);
            }
        }
        for member in &g.members {
            let shares = g.v().shares(member);
            if shares > 0 {
                flat(g.v().try_redeem_in_kind(
                    member,
                    &shares,
                    &0,
                    &g.receipts(),
                    &Vec::<Address>::new(&e),
                ))
                .unwrap_or_else(|x| panic!("a member cannot leave: {x}"));
            }
        }
        assert_eq!(g.v().valuation().total_shares, 0);
    }
}

fn reordered(slice: u64) {
    let number = |name: &str, default: u64| {
        std::env::var(name)
            .ok()
            .and_then(|x| x.parse().ok())
            .unwrap_or(default)
    };
    let (worlds, rounds) = (number("ADV_WORLDS", 6), number("ADV_ROUNDS", 10));
    let mut counts = std::collections::BTreeMap::<&str, (u32, u32)>::new();
    let mut reserved = 0u32;
    let mut seeds = std::vec::Vec::new();
    let mut env = None;
    for n in 0..worlds {
        let seed = SEED ^ 0xC0_0000 ^ (slice << 40) ^ ((n + 1) << 32);
        let mut rng = Rng(seed);
        let mut run = Run::new();
        for _ in 0..rounds {
            for op in run.batch(&mut rng) {
                reserved += u32::from(run.books().requests.iter().any(|r| r.3 > 0));
                let ok = run.apply(&op);
                let c = counts.entry(op.name()).or_default();
                if ok {
                    c.0 += 1;
                } else {
                    c.1 += 1;
                }
            }
        }
        run.everyone_leaves();
        env = Some(run.g.e.clone());
        seeds.push(
            serde_json::json!({ "seed": format!("{seed:#x}"), "requests": run.issued.len() }),
        );
        println!(
            "world {n} of slice {slice}: seed {seed:#x}, {} requests issued",
            run.issued.len()
        );
    }
    println!("slice {slice}: (accepted, refused) per operation {counts:?}");
    println!("slice {slice}: {reserved} of the items ran while cash was held for an exit");
    assert!(reserved > 0, "no cash was ever held for an exit");
    for name in [
        "deposit",
        "finalize",
        "request_redeem",
        "unwind_for_exit",
        "execute_redeem",
        "agent enter/supply",
        "agent exit/withdraw",
    ] {
        let c = counts.get(name).copied().unwrap_or_default();
        assert!(
            c.0 > 0,
            "{name} never succeeded, so the run shows nothing about it"
        );
    }
    let table: std::collections::BTreeMap<_, _> = counts
        .iter()
        .map(|(k, v)| (*k, serde_json::json!({ "accepted": v.0, "refused": v.1 })))
        .collect();
    record(
        &env.unwrap(),
        &format!("reordered_and_repeated_operations_{slice}"),
        "P15-T03",
        None,
        serde_json::json!({
            "worlds": seeds,
            "rounds_per_world": rounds,
            "items_by_operation": table,
            "items_run_while_cash_was_held_for_an_exit": reserved,
            "invariant_violations": 0,
        }),
    );
}

#[test]
fn reordered_and_repeated_operations_0() {
    reordered(0);
}
#[test]
fn reordered_and_repeated_operations_1() {
    reordered(1);
}
