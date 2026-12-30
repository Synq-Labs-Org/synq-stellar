//! The ids of `packages/goals/vectors/terms.json` are this contract's own. After a change of the terms,
//! `GOAL_VECTORS_WRITE=1` writes them again; the client's test then has to reproduce them.

use serde_json::Value;
use soroban_sdk::{Address, BytesN, Env, String, Vec};
use sync_goal_vault::{GoalVault, GoalVaultClient, Terms};

fn hex32(env: &Env, text: &str) -> BytesN<32> {
    let mut b = [0u8; 32];
    for (i, byte) in b.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).unwrap();
    }
    BytesN::from_array(env, &b)
}

#[test]
fn the_vectors_are_the_contracts_ids() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/goals/vectors/terms.json"
    );
    let mut all: std::vec::Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    for vector in &mut all {
        let env = Env::default();
        let address = |v: &Value| Address::from_string(&String::from_str(&env, v.as_str().unwrap()));
        let contract = address(&vector["contract"]);
        env.register_at(&contract, GoalVault, ());
        let t = &vector["terms"];
        let mut members = Vec::new(&env);
        for m in t["members"].as_array().unwrap() {
            members.push_back(address(m));
        }
        let terms = Terms {
            creator: address(&t["creator"]),
            members,
            token: address(&t["token"]),
            payee: address(&t["payee"]),
            target: t["target"].as_str().unwrap().parse().unwrap(),
            deadline: t["deadline"].as_str().unwrap().parse().unwrap(),
            note_hash: hex32(&env, t["noteHash"].as_str().unwrap()),
            salt: hex32(&env, t["salt"].as_str().unwrap()),
        };
        let id: std::string::String = GoalVaultClient::new(&env, &contract)
            .id_of(&terms)
            .to_array()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if std::env::var_os("GOAL_VECTORS_WRITE").is_some() {
            vector["id"] = Value::String(id);
        } else {
            assert_eq!(vector["id"].as_str(), Some(id.as_str()));
        }
    }
    if std::env::var_os("GOAL_VECTORS_WRITE").is_some() {
        let text = serde_json::to_string_pretty(&all).unwrap() + "\n";
        std::fs::write(path, text).unwrap();
    }
}
