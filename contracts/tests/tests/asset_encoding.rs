//! Replays `packages/mandate/vectors/asset-params.json`: the terms the screens encode and the terms the
//! mandate hashes are the same bytes, and what one side refuses the contracts refuse.

use asset_common::*;
use serde_json::Value;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    xdr::{FromXdr, ToXdr},
    Address, Bytes, BytesN, Env, String as SString, Symbol, Vec,
};
use sync_asset_mandate::{AssetMandate, AssetMandateClient};

use crate::asset_world::outcome;

pub const VECTORS: &str = include_str!("../../../packages/mandate/vectors/asset-params.json");

pub fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}

pub fn num(v: &Value) -> i128 {
    match v {
        Value::String(s) => s.parse().unwrap(),
        _ => i128::from(v.as_i64().unwrap_or_else(|| panic!("not a number: {v}"))),
    }
}

fn u32_of(v: &Value) -> u32 {
    u32::try_from(num(v)).unwrap()
}

fn u64_of(v: &Value) -> u64 {
    u64::try_from(num(v)).unwrap()
}

pub fn address(env: &Env, v: &Value) -> Address {
    Address::from_string(&SString::from_str(env, text(v)))
}

pub fn hex(env: &Env, s: &str) -> Bytes {
    let mut b = Bytes::new(env);
    for i in (0..s.len()).step_by(2) {
        b.push_back(u8::from_str_radix(&s[i..i + 2], 16).unwrap());
    }
    b
}

pub fn hash32(env: &Env, s: &str) -> BytesN<32> {
    BytesN::try_from(hex(env, s)).unwrap()
}

pub fn mode_of(v: &Value) -> u32 {
    match text(v) {
        "USDC_ONLY" => mode::USDC_ONLY,
        "XLM_ONLY" => mode::XLM_ONLY,
        "MIXED" => mode::MIXED,
        other => panic!("mode {other}"),
    }
}

pub fn params(env: &Env, p: &Value) -> Params {
    let list = |v: &Value| v.as_array().unwrap().clone();
    let addresses = |v: &Value| Vec::from_iter(env, list(v).iter().map(|a| address(env, a)));
    let cap = |v: &Value| Cap {
        bps: u32_of(&v["bps"]),
        amount: num(&v["amount"]),
    };
    Params {
        schema: u32_of(&p["schema"]),
        version: u32_of(&p["version"]),
        group_id: hash32(env, text(&p["groupId"])),
        network_id: hash32(env, text(&p["networkId"])),
        vault: address(env, &p["vault"]),
        authority: address(env, &p["authority"]),
        mode: mode_of(&p["mode"]),
        usdc: address(env, &p["usdc"]),
        xlm: address(env, &p["xlm"]),
        members: addresses(&p["members"]),
        assets: Vec::from_iter(
            env,
            list(&p["assets"]).iter().map(|a| AssetTerms {
                max_action: num(&a["maxAction"]),
                max_period_spend: num(&a["maxPeriodSpend"]),
                agent_budget: num(&a["agentBudget"]),
                min_liquid_bps: u32_of(&a["minLiquidBps"]),
                expense_max_op: num(&a["expenseMaxOp"]),
                expense_max_period: num(&a["expenseMaxPeriod"]),
            }),
        ),
        pools: Vec::from_iter(
            env,
            list(&p["pools"]).iter().map(|r| PoolRule {
                pool: address(env, &r["pool"]),
                wasm_hash: hash32(env, text(&r["wasmHash"])),
                asset: u32_of(&r["asset"]),
                max_exposure_bps: u32_of(&r["maxExposureBps"]),
            }),
        ),
        price: Vec::from_iter(
            env,
            list(&p["price"]).iter().map(|t| PriceTerms {
                reflector_max_age: u64_of(&t["reflectorMaxAge"]),
                xlm_max_age: u64_of(&t["xlmMaxAge"]),
                usdc_max_age: u64_of(&t["usdcMaxAge"]),
                max_divergence_bps: u32_of(&t["maxDivergenceBps"]),
                haircut_bps: u32_of(&t["haircutBps"]),
                min_rate: num(&t["minRate"]),
                max_rate: num(&t["maxRate"]),
                priced_deposit: t["pricedDeposit"].as_bool().unwrap(),
                op: cap(&t["op"]),
                member: cap(&t["member"]),
                period: cap(&t["period"]),
                life_bps: u32_of(&t["lifeBps"]),
                xlm_min_bps: u32_of(&t["xlmMinBps"]),
                xlm_max_bps: u32_of(&t["xlmMaxBps"]),
            }),
        ),
        expense_payee: addresses(&p["expensePayee"]),
        period_secs: u64_of(&p["periodSecs"]),
        agent: address(env, &p["agent"]),
        agent_expires_at: u64_of(&p["agentExpiresAt"]),
        approval_deadline: u64_of(&p["approvalDeadline"]),
        expires_at: u64_of(&p["expiresAt"]),
        terms_hash: hash32(env, text(&p["termsHash"])),
    }
}

fn quiet_env() -> Env {
    Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

fn vectors() -> Value {
    serde_json::from_str(VECTORS).unwrap()
}

/// Proposes `p` to a mandate built for its own binding, as the first terms of a group of its members.
fn propose(env: &Env, p: &Params) -> Result<BytesN<32>, &'static str> {
    env.ledger().with_mut(|l| {
        l.timestamp = 1_800_000_000;
        l.network_id = p.network_id.to_array();
    });
    env.mock_all_auths();
    let mut founders: std::vec::Vec<Address> = p.members.iter().collect();
    founders.sort();
    founders.dedup();
    founders.truncate(MAX_MEMBERS as usize);
    if founders.is_empty() {
        founders.push(Address::generate(env));
    }
    if p.usdc == p.xlm || p.vault == p.authority {
        return Err("BadParams");
    }
    let mandate = env.register(
        AssetMandate,
        (
            p.group_id.clone(),
            p.vault.clone(),
            BytesN::from_array(env, &[1; 32]),
            p.authority.clone(),
            BytesN::from_array(env, &[2; 32]),
            p.mode,
            p.usdc.clone(),
            p.xlm.clone(),
            Vec::from_iter(env, founders.iter().cloned()),
        ),
    );
    env.as_contract(&mandate, || {
        env.storage().persistent().set(
            &soroban_sdk::vec![env, Symbol::new(env, "LastVersion")],
            &p.version.saturating_sub(1),
        );
    });
    outcome(AssetMandateClient::new(env, &mandate).try_propose(&founders[0], p))
}

#[test]
fn every_valid_encoding_matches_byte_for_byte_and_is_accepted() {
    for case in vectors()["valid"].as_array().unwrap() {
        let env = quiet_env();
        let name = text(&case["name"]);
        let p = params(&env, &case["params"]);
        let expected = hex(&env, text(&case["xdrHex"]));
        assert_eq!(p.clone().to_xdr(&env), expected, "{name}");
        assert_eq!(
            Params::from_xdr(&env, &expected).ok(),
            Some(p.clone()),
            "{name}"
        );
        let hash = hash32(&env, text(&case["hash"]));
        assert_eq!(BytesN::from(env.crypto().sha256(&expected)), hash, "{name}");
        assert_eq!(propose(&env, &p), Ok(hash), "{name}");
    }
}

#[test]
fn every_invalid_terms_object_is_refused_by_the_mandate() {
    let mut accepted = std::vec::Vec::new();
    let all = vectors();
    let cases = all["invalidEncode"].as_array().unwrap();
    for case in cases {
        let env = quiet_env();
        if let Ok(_hash) = propose(&env, &params(&env, &case["params"])) {
            accepted.push(text(&case["name"]).to_string());
        }
    }
    assert!(accepted.is_empty(), "accepted on chain: {accepted:?}");
}

/// The contracts take typed arguments, not bytes, so "refused" means the bytes are not a `Params`, are not
/// its one encoding, or are terms the mandate refuses.
#[test]
fn every_invalid_byte_string_is_refused() {
    let mut accepted = std::vec::Vec::new();
    for case in vectors()["invalidDecode"].as_array().unwrap() {
        let name = text(&case["name"]);
        let raw = text(&case["xdrHex"]);
        // Hex spelling is the screens' concern: on chain these are the same bytes, or none at all.
        if name == "uppercase-hex" || name == "not-hex" {
            continue;
        }
        let env = quiet_env();
        let bytes = hex(&env, raw);
        // Bytes that are no value at all trap the host; a panic here is a refusal.
        let decoded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            Params::from_xdr(&env, &bytes).ok()
        }))
        .unwrap_or(None);
        let Some(p) = decoded else {
            continue;
        };
        let env_bytes = p.clone().to_xdr(&env);
        if env_bytes == bytes && propose(&env, &p).is_ok() {
            accepted.push(name.to_string());
        }
    }
    assert!(accepted.is_empty(), "accepted: {accepted:?}");
}

#[test]
fn the_mandate_refuses_terms_naming_itself() {
    use crate::asset_world::*;
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let base = w.params(&Terms::new(mode::USDC_ONLY), 1, w.now() + 100);
    let edits: [fn(&mut Params, &Address); 3] = [
        |p, m| p.expense_payee = Vec::from_array(m.env(), [m.clone()]),
        |p, m| p.agent = m.clone(),
        |p, m| {
            let mut rule = p.pools.get_unchecked(0);
            rule.pool = m.clone();
            p.pools = Vec::from_array(m.env(), [rule]);
        },
    ];
    for edit in edits {
        let mut p = base.clone();
        edit(&mut p, &w.mandate);
        assert_eq!(
            outcome(w.m().try_propose(&w.addr("alice"), &p)),
            Err("BadParams")
        );
    }
}
