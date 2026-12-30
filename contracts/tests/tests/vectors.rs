//! LOCAL_UNIT. The XDR and SHA-256 of the real `MandateParams` contract type must reproduce the shared
//! vectors in `tests/unit/mandate-vectors`, with and without a debt rule.

use serde_json::Value;
use soroban_sdk::{xdr::ToXdr, Address, Bytes, BytesN, Env, String as SString, Vec};
use sync_common::{Debt, DebtRule, MandateParams, PoolRule};

fn hex(s: &str) -> std::vec::Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_else(|| panic!("string field {k}"))
}

fn num<T: std::str::FromStr>(v: &Value, k: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    match &v[k] {
        Value::String(s) => s.parse().unwrap(),
        Value::Number(n) => n.to_string().parse().unwrap(),
        other => panic!("numeric field {k}: {other}"),
    }
}

fn params(env: &Env, p: &Value) -> MandateParams {
    let addr = |s: &str| Address::from_string(&SString::from_str(env, s));
    let b32 = |s: &str| BytesN::<32>::from_array(env, &hex(s).try_into().unwrap());
    let mut members = Vec::new(env);
    for m in p["members"].as_array().unwrap() {
        members.push_back(addr(m.as_str().unwrap()));
    }
    let mut pools = Vec::new(env);
    for r in p["pools"].as_array().unwrap() {
        pools.push_back(PoolRule {
            pool: addr(text(r, "pool")),
            wasm_hash: b32(text(r, "wasmHash")),
            max_exposure_bps: num(r, "maxExposureBps"),
        });
    }
    let debt = &p["debt"];
    let debt = Debt((!debt.is_null()).then(|| DebtRule {
        asset: addr(text(debt, "asset")),
        max_debt: num(debt, "maxDebt"),
        min_health_bps: num(debt, "minHealthBps"),
    }));
    MandateParams {
        version: num(p, "version"),
        group_id: b32(text(p, "groupId")),
        network_id: b32(text(p, "networkId")),
        vault: addr(text(p, "vault")),
        authority: addr(text(p, "authority")),
        asset: addr(text(p, "asset")),
        members,
        pools,
        debt,
        min_liquid_bps: num(p, "minLiquidBps"),
        max_action: num(p, "maxAction"),
        max_period_spend: num(p, "maxPeriodSpend"),
        period_secs: num(p, "periodSecs"),
        agent_budget: num(p, "agentBudget"),
        agent: addr(text(p, "agent")),
        agent_expires_at: num(p, "agentExpiresAt"),
        oracle_max_age: num(p, "oracleMaxAge"),
        oracle_max_dev_bps: num(p, "oracleMaxDevBps"),
        approval_deadline: num(p, "approvalDeadline"),
        expires_at: num(p, "expiresAt"),
        terms_hash: b32(text(p, "termsHash")),
    }
}

#[test]
fn mandate_vectors_match_real_type() {
    let dir = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/unit/mandate-vectors"
    );
    let (mut with_debt, mut without_debt, mut count) = (0, 0, 0);
    let mut files: std::vec::Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    for path in files {
        let doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let env = Env::default();
        let p = params(&env, &doc["params"]);
        if p.debt.0.is_some() {
            with_debt += 1;
        } else {
            without_debt += 1;
        }
        let xdr = p.clone().to_xdr(&env);
        let expected = Bytes::from_slice(&env, &hex(text(&doc, "xdrHex")));
        assert_eq!(xdr, expected, "XDR differs for {}", path.display());
        let hash: BytesN<32> = env.crypto().sha256(&xdr).into();
        let want = BytesN::from_array(&env, &hex(text(&doc, "hash")).try_into().unwrap());
        assert_eq!(hash, want, "hash differs for {}", path.display());
        // Decoding gives the same value back.
        use soroban_sdk::xdr::FromXdr;
        assert_eq!(MandateParams::from_xdr(&env, &xdr).unwrap(), p);
        count += 1;
    }
    assert!(count >= 3 && with_debt > 0 && without_debt > 0);
}
