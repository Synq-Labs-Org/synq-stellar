//! Replays `packages/kernel/vectors/asset-actions.json` through `execute`: each case's state is written into
//! the vault, mandate, authority and fixture pool at the vector's own addresses, and the agent's ticket must
//! end as the kernel says.

use asset_common::*;
use serde_json::Value;
use soroban_sdk::{
    contracttype, testutils::Ledger as _, Address, BytesN, Env, IntoVal, Map, Symbol, Val, Vec,
};
use sync_asset_authority::{AssetAuthority, AssetAuthorityClient, PeriodUse};
use sync_asset_mandate::AssetMandate;
use sync_asset_vault::{AssetVault, AssetVaultClient, Book, PoolKey, Window};
use sync_common::Ticket;
use sync_tests::{FixtureOracle, FixturePool, FixturePoolClient, UNIT};

use crate::asset_encoding::{address, hash32, mode_of, num, params, text};
use crate::asset_hostile::{HostileToken, HostileTokenClient};
use crate::asset_world::{outcome, wasm_hash, Chainlink, Reflector, TESTNET};

const VECTORS: &str = include_str!("../../../packages/kernel/vectors/asset-actions.json");

/// What the mandate keeps under its `Active` key.
#[contracttype]
#[derive(Clone)]
struct Version {
    active: Active,
    seq: u32,
    since: u64,
}

#[contracttype]
#[derive(Clone)]
struct Positions {
    liabilities: Map<u32, i128>,
    collateral: Map<u32, i128>,
    supply: Map<u32, i128>,
}

fn set<V: IntoVal<Env, Val>>(env: &Env, at: &Address, key: impl IntoVal<Env, Val>, value: V) {
    env.as_contract(at, || {
        env.storage().persistent().set(&key.into_val(env), &value)
    });
}

fn name(env: &Env, s: &str) -> Symbol {
    Symbol::new(env, s)
}

/// Refusals the chain has no place for: the ticket carries no network, vault or mode, and no extra fields.
fn off_chain_only(reason: &str) -> bool {
    matches!(
        reason,
        "NETWORK_MISMATCH" | "VAULT_MISMATCH" | "MODE_MISMATCH" | "INVALID_ACTION"
    )
}

/// The contract error names that mean the kernel's reason.
fn errors(reason: &str) -> &'static [&'static str] {
    match reason {
        "PAUSED" => &["Paused"],
        "AGENT_REVOKED" => &["AgentRevoked"],
        "EXPIRED" | "AGENT_EXPIRED" => &["Expired"],
        "MANDATE_HASH_MISMATCH" | "EPOCH_MISMATCH" => &["StaleMandate", "HashMismatch"],
        "AGENT_MISMATCH" => &["NotHolder", "NotAgent"],
        "ACTION_NOT_ALLOWED" => &["ActionNotAllowed", "BadAction"],
        // The authority answers first: the token is not the one of the lease's asset (design 7.2).
        "ASSET_NOT_ALLOWED" => &["PoolNotAllowed"],
        "DEADLINE_PASSED" => &["DeadlinePassed"],
        "NONCE_USED" => &["NonceUsed"],
        "BAD_AMOUNT" | "ACTION_LIMIT_EXCEEDED" | "POSITION_INSUFFICIENT" => &["BadAmount"],
        "POOL_NOT_ALLOWED" => &["PoolNotAllowed", "UnknownPool"],
        "POOL_WASM_MISMATCH" => &["PoolCodeMismatch"],
        "EXPENSE_DENIED" => &["ExpenseDenied", "PoolNotAllowed"],
        "BUDGET_EXCEEDED" => &["OverBudget"],
        "PERIOD_LIMIT_EXCEEDED" => &["PeriodCap"],
        "INSOLVENT" => &["Insolvent"],
        "TOO_MANY_POOLS" => &["TooManyPools"],
        "HOLDER_UNAPPROVED" => &["HolderUnapproved"],
        "EXPENSE_CAP" => &["ExpenseCap"],
        // For a withdrawal the pool refuses by itself: here its token will not overdraw.
        "INSUFFICIENT_LIQUIDITY" => &["InsufficientLiquidity", "trap", "token"],
        "MIN_EFFECT_TOO_LOW" => &["MinEffect"],
        "LIQUID_RESERVE" => &["LiquidReserve"],
        "EXPOSURE_LIMIT" => &["Exposure"],
        other => panic!("unknown reason {other}"),
    }
}

struct Outcome {
    /// The measured effect and the position after it.
    result: Result<(i128, i128), &'static str>,
    held: i128,
}

fn run(c: &Value) -> Outcome {
    let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let terms = &c["terms"];
    let mandate_state = &c["mandate"];
    let snap = &c["snapshot"];
    let action_ = &c["action"];
    let now = u64::try_from(num(&c["now"])).unwrap();
    env.ledger().with_mut(|l| {
        l.timestamp = now;
        l.sequence_number = 1_000;
        // A MIXED vault is only built on testnet.
        l.network_id = TESTNET;
        l.min_persistent_entry_ttl = 500_000;
        l.min_temp_entry_ttl = 1_000_000;
        l.max_entry_ttl = 3_000_000;
    });
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();

    let mut p = params(&env, terms);
    let tokens = [p.usdc.clone(), p.xlm.clone()];
    for t in &tokens {
        env.register_at(t, HostileToken, ());
    }
    let feeds = env.register(FixtureOracle, ());
    let positions = snap["positions"].as_array().unwrap();
    // The fixture pool stands at the vector's address; a rule keeps its own hash only where the case
    // means the deployed code to differ.
    let mut pools: std::vec::Vec<Address> = std::vec::Vec::new();
    for x in positions {
        let pool = address(&env, &x["pool"]);
        if !pools.contains(&pool) {
            env.register_at(&pool, FixturePool, (feeds.clone(),));
            for t in &tokens {
                FixturePoolClient::new(&env, &pool).add_reserve(t);
            }
            pools.push(pool);
        }
    }
    for rule in p.pools.iter() {
        if !pools.contains(&rule.pool) {
            env.register_at(&rule.pool, FixturePool, (feeds.clone(),));
            for t in &tokens {
                FixturePoolClient::new(&env, &rule.pool).add_reserve(t);
            }
            pools.push(rule.pool.clone());
        }
    }
    let pool_code = wasm_hash(&pools[0]);
    let mut rules = Vec::new(&env);
    for (i, mut rule) in p.pools.iter().enumerate() {
        let written = text(&terms["pools"][i]["wasmHash"]);
        let differs = positions.iter().any(|x| {
            x["pool"] == terms["pools"][i]["pool"]
                && x["asset"] == terms["pools"][i]["asset"]
                && text(&x["wasmHash"]) != written
        });
        if !differs {
            rule.wasm_hash = pool_code.clone();
        }
        rules.push_back(rule);
    }
    p.pools = rules;

    let vault = p.vault.clone();
    let authority = p.authority.clone();
    let mandate = address(&env, &Value::String(MANDATE.to_string()));
    let mut oracle: Vec<OracleConfig> = Vec::new(&env);
    if p.mode == mode::MIXED {
        let (r, l) = (env.register(Reflector, ()), env.register(Chainlink, ()));
        oracle.push_back(OracleConfig {
            reflector_hash: wasm_hash(&r),
            chainlink_hash: wasm_hash(&l),
            reflector: r,
            chainlink: l,
            feed_xlm: BytesN::from_array(&env, &[1; 32]),
            feed_usdc: BytesN::from_array(&env, &[2; 32]),
        });
    }
    env.register_at(
        &vault,
        AssetVault,
        (VaultConfig {
            mode: p.mode,
            mandate: mandate.clone(),
            authority: authority.clone(),
            usdc: p.usdc.clone(),
            xlm: p.xlm.clone(),
            min_first: Vec::from_array(&env, [UNIT, UNIT]),
            allow_priced_deposit: false,
            oracle,
        },),
    );
    env.register_at(&authority, AssetAuthority, (mandate.clone(), vault.clone()));
    env.register_at(
        &mandate,
        AssetMandate,
        (
            p.group_id.clone(),
            vault.clone(),
            wasm_hash(&vault),
            authority.clone(),
            wasm_hash(&authority),
            p.mode,
            p.usdc.clone(),
            p.xlm.clone(),
            p.members.clone(),
        ),
    );
    env.ledger()
        .with_mut(|l| l.network_id = p.network_id.to_array());

    // The mandate: these terms active, under the case's state.
    let hash = hash32(&env, text(&c["termsHash"]));
    let epoch = u32::try_from(num(&mandate_state["epoch"])).unwrap();
    let mut active = Version {
        active: Active {
            params: p.clone(),
            hash: hash.clone(),
            epoch,
            paused: false,
            agent_revoked: false,
        },
        seq: 1,
        since: 0,
    };
    let active_key = Vec::from_array(&env, [name(&env, "Active")]);
    set(&env, &mandate, active_key.clone(), active.clone());
    for h in snap["approvedHolders"].as_array().into_iter().flatten() {
        let key = (name(&env, "Approval"), 1_u32, address(&env, h));
        set(&env, &mandate, key, true);
    }

    // The books, pools and token balances.
    let free = [num(&snap["free"][0]), num(&snap["free"][1])];
    let earmarked = [num(&snap["earmarked"][0]), num(&snap["earmarked"][1])];
    let total = num(&snap["totalShares"]);
    let book = Book {
        free: Vec::from_array(&env, free),
        earmarked: Vec::from_array(&env, earmarked),
        earmark_epoch: Vec::from_array(&env, [0, 0]),
        total_shares: total,
        locked: num(&snap["lockedShares"]),
        priced_life_ppm: 0,
    };
    set(
        &env,
        &vault,
        Vec::from_array(&env, [name(&env, "Book")]),
        book,
    );
    for (i, t) in tokens.iter().enumerate() {
        HostileTokenClient::new(&env, t).mint(&vault, &free[i]);
    }
    let mut holders = Vec::new(&env);
    for h in snap["holders"].as_array().unwrap() {
        holders.push_back(address(&env, h));
    }
    for (i, h) in holders.iter().enumerate() {
        let each = total / i128::from(holders.len());
        let rest = total - each * i128::from(holders.len() - 1);
        let shares = if i == 0 { rest } else { each };
        set(&env, &vault, (name(&env, "Shares"), h.clone()), shares);
    }
    set(
        &env,
        &vault,
        Vec::from_array(&env, [name(&env, "Holders")]),
        holders,
    );
    let mut open: std::vec::Vec<(Address, u32)> = std::vec::Vec::new();
    for x in positions {
        let pool = address(&env, &x["pool"]);
        let asset = u32::try_from(num(&x["asset"])).unwrap();
        let client = FixturePoolClient::new(&env, &pool);
        let token = &tokens[asset as usize];
        let index = client.get_reserve(token).config.index;
        client.set_rates(token, &num(&x["rate"]), &1_000_000_000_000);
        HostileTokenClient::new(&env, token).mint(&pool, &num(&x["liquidity"]));
        let b = num(&x["bTokens"]);
        // An empty position is never listed on chain, except where the case means the payee to be in
        // the list, a state the contracts cannot reach by themselves.
        if b == 0 && p.expense_payee.contains(&pool) {
            open.push((pool.clone(), asset));
        }
        if b > 0 {
            env.as_contract(&pool, || {
                let key = (name(&env, "Positions"), vault.clone());
                let mut at: Positions = env.storage().persistent().get(&key).unwrap_or(Positions {
                    liabilities: Map::new(&env),
                    collateral: Map::new(&env),
                    supply: Map::new(&env),
                });
                at.supply.set(index, b);
                env.storage().persistent().set(&key, &at);
            });
            open.push((pool, asset));
        }
    }
    open.sort();
    let mut list = Vec::new(&env);
    for (pool, asset) in open {
        list.push_back(PoolKey { pool, asset });
    }
    set(
        &env,
        &vault,
        Vec::from_array(&env, [name(&env, "Pools")]),
        list,
    );

    // The leases the agent opened while the terms were open, then what it has used.
    let a = AssetAuthorityClient::new(&env, &authority);
    let mut leases = [0_u64; 2];
    let clock = env.ledger().timestamp();
    env.ledger().with_mut(|l| l.timestamp = 0);
    for asset in [USDC, XLM] {
        if mode::allows(p.mode, asset) {
            leases[asset as usize] = a.open_root(&p.agent, &asset);
        }
    }
    env.ledger().with_mut(|l| l.timestamp = clock);
    for asset in [USDC, XLM] {
        let i = asset as usize;
        if leases[i] != 0 {
            let mut lease = a.lease(&leases[i]).unwrap();
            lease.spent = num(&snap["agentSpent"][i]);
            set(&env, &authority, (name(&env, "Lease"), leases[i]), lease);
        }
        let window = |v: &Value| (u64::try_from(num(&v["start"])).unwrap(), num(&v["used"]));
        let (start, used) = window(&snap["agentWindow"][i]);
        set(
            &env,
            &authority,
            (name(&env, "Period"), asset),
            PeriodUse { start, used },
        );
        let (start, used) = window(&snap["expenseWindow"][i]);
        set(
            &env,
            &vault,
            (name(&env, "ExpenseWindow"), asset),
            Window { start, used },
        );
    }
    for n in snap["usedNonces"].as_array().unwrap() {
        let key = (name(&env, "Nonce"), p.agent.clone(), hash32(&env, text(n)));
        set(&env, &authority, key, true);
    }
    active.active.paused = mandate_state["paused"].as_bool().unwrap();
    active.active.agent_revoked = mandate_state["agentRevoked"].as_bool().unwrap();
    set(&env, &mandate, active_key, active);

    let token = address(&env, &action_["asset"]);
    // 2 for a token that is neither of the two.
    let asset = tokens
        .iter()
        .position(|t| *t == token)
        .map_or(2, |i| i as u32);
    let target = address(&env, &action_["pool"]);
    let written = text(&action_["mandateHash"]);
    let ticket = Ticket {
        agent: address(&env, &action_["agent"]),
        lease: leases
            .get(asset as usize)
            .copied()
            .filter(|l| *l != 0)
            .unwrap_or_else(|| leases[0].max(leases[1])),
        action: match text(&action_["action"]) {
            "SUPPLY" => action::SUPPLY,
            "WITHDRAW" => action::WITHDRAW,
            "EXPENSE" => action::EXPENSE,
            // No swap exists: any other bit.
            _ => 4,
        },
        pool: target.clone(),
        asset: token.clone(),
        amount: num(&action_["amount"]),
        min_effect: num(&action_["minEffect"]),
        nonce: hash32(&env, text(&action_["nonce"])),
        deadline: u64::try_from(num(&action_["deadline"])).unwrap(),
        mandate_hash: hash32(&env, written),
        epoch: u32::try_from(num(&action_["epoch"])).unwrap(),
        snapshot_hash: BytesN::from_array(&env, &[1; 32]),
        plan_hash: BytesN::from_array(&env, &[2; 32]),
    };
    let v = AssetVaultClient::new(&env, &vault);
    let result = outcome(v.try_execute(&ticket));
    let position = || {
        if !pools.contains(&target) {
            return 0;
        }
        let client = FixturePoolClient::new(&env, &target);
        let reserve = client.get_reserve(&tokens[asset as usize]);
        client
            .get_positions(&vault)
            .supply
            .get(reserve.config.index)
            .unwrap_or(0)
            * reserve.data.b_rate
            / 1_000_000_000_000
    };
    let result = result.map(|effect| (effect, position()));
    let held = match result {
        Ok(_) => {
            let all = v.valuation();
            if asset == USDC {
                all.0
            } else {
                all.1
            }
        }
        Err(_) => 0,
    };
    Outcome { result, held }
}

/// Any contract address the vectors do not use.
const MANDATE: &str = "CB4XS6LZPF4XS6LZPF4XS6LZPF4XS6LZPF4XS6LZPF4XS6LZPF4XSX4Y";

#[test]
fn every_decision_case_ends_on_chain_as_the_kernel_says() {
    let all: Value = serde_json::from_str(VECTORS).unwrap();
    let mut wrong = std::vec::Vec::new();
    let (mut allowed, mut refused, mut skipped) = (0, 0, 0);
    for c in all["cases"].as_array().unwrap() {
        let case = text(&c["name"]);
        let verdict = text(&c["result"]["verdict"]);
        let reasons: std::vec::Vec<&str> = c["result"]["reasons"]
            .as_array()
            .map(|r| r.iter().map(text).collect())
            .unwrap_or_default();
        if reasons.iter().any(|r| off_chain_only(r)) {
            skipped += 1;
            continue;
        }
        let _ = mode_of(&c["mode"]);
        let got = run(c);
        if verdict == "ALLOW" {
            allowed += 1;
            let e = &c["result"]["effect"];
            let effect = ["gain", "receipt", "paid"]
                .iter()
                .find(|k| !e[**k].is_null())
                .map(|k| num(&e[*k]))
                .unwrap();
            match got.result {
                Ok((measured, position)) => {
                    if measured != effect
                        || (!e["position"].is_null() && position != num(&e["position"]))
                        || (!e["held"].is_null() && got.held != num(&e["held"]))
                    {
                        wrong.push(format!(
                            "{case}: kernel {e}, contract effect {measured} position {position} held {}",
                            got.held
                        ));
                    }
                }
                Err(error) => wrong.push(format!("{case}: kernel ALLOW, contract {error}")),
            }
        } else {
            refused += 1;
            match got.result {
                Ok(_) => wrong.push(format!("{case}: kernel {reasons:?}, contract ALLOW")),
                Err(error) => {
                    if !errors(reasons[0]).contains(&error) {
                        let later = reasons.iter().any(|r| errors(r).contains(&error));
                        wrong.push(format!(
                            "{case}: kernel {reasons:?}, contract {error}{}",
                            if later { " (a later reason)" } else { "" }
                        ));
                    }
                }
            }
        }
    }
    std::println!("allowed {allowed}, refused {refused}, off-chain only {skipped}");
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
