//! Replays every step of `packages/capital/vectors/asset-vault.json` against the contracts and compares
//! each result and the whole state after it.

use asset_common::*;
use serde_json::{json, Map, Value};
use soroban_sdk::Vec;
use sync_asset_vault::Leg;
use sync_common::Intent;

use crate::asset_world::*;

fn num(v: &Value) -> i128 {
    v.as_str().unwrap().parse().unwrap()
}
fn time(v: &Value) -> u64 {
    v.as_str().unwrap().parse().unwrap()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap()
}
fn asset(v: &Value) -> u32 {
    text(v).parse().unwrap()
}

fn terms(t: &Value) -> Terms {
    let a = |x: &Value| AssetTerms {
        max_action: num(&x["maxAction"]),
        max_period_spend: num(&x["maxPeriodSpend"]),
        agent_budget: num(&x["agentBudget"]),
        min_liquid_bps: num(&x["minLiquidBps"]) as u32,
        expense_max_op: num(&x["expenseMaxOp"]),
        expense_max_period: num(&x["expenseMaxPeriod"]),
    };
    let price = t["mixed"].as_object().map(|m| {
        let cap = |c: &Value| Cap {
            bps: num(&c["bps"]) as u32,
            amount: num(&c["amount"]),
        };
        PriceTerms {
            reflector_max_age: time(&m["reflectorMaxAge"]),
            xlm_max_age: time(&m["xlmMaxAge"]),
            usdc_max_age: time(&m["usdcMaxAge"]),
            max_divergence_bps: num(&m["maxDivergenceBps"]) as u32,
            haircut_bps: num(&m["haircutBps"]) as u32,
            min_rate: num(&m["minRate"]),
            max_rate: num(&m["maxRate"]),
            priced_deposit: m["pricedDeposit"].as_bool().unwrap(),
            op: cap(&m["caps"]["op"]),
            member: cap(&m["caps"]["member"]),
            period: cap(&m["caps"]["period"]),
            life_bps: num(&m["caps"]["lifeBps"]) as u32,
            xlm_min_bps: num(&m["xlmMinBps"]) as u32,
            xlm_max_bps: num(&m["xlmMaxBps"]) as u32,
        }
    });
    Terms {
        members: t["members"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| text(m).to_string())
            .collect(),
        expires_at: time(&t["expiresAt"]),
        agent_expires_at: time(&t["agentExpiresAt"]),
        period_secs: time(&t["periodSecs"]),
        asset: [a(&t["asset"][0]), a(&t["asset"][1])],
        max_exposure_bps: 0,
        rules: Some(
            t["pools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| {
                    (
                        text(&r["pool"]).to_string(),
                        asset(&r["asset"]),
                        num(&r["maxExposureBps"]) as u32,
                    )
                })
                .collect(),
        ),
        price,
        payee: t["expensePayee"].as_str().map(str::to_string),
    }
}

fn feeds(w: &World, f: &Value) {
    w.reflector_price(
        "XLM",
        num(&f["reflectorXlm"]["price"]),
        time(&f["reflectorXlm"]["timestamp"]),
    );
    w.reflector_price(
        "USDC",
        num(&f["reflectorUsdc"]["price"]),
        time(&f["reflectorUsdc"]["timestamp"]),
    );
    w.chainlink_price(
        "XLM",
        num(&f["chainlinkXlm"]["price"]),
        time(&f["chainlinkXlm"]["timestamp"]),
    );
    w.chainlink_price(
        "USDC",
        num(&f["chainlinkUsdc"]["price"]),
        time(&f["chainlinkUsdc"]["timestamp"]),
    );
}

fn world(s: &Value) -> World {
    let initial = &s["initial"];
    let mode_ = match text(&s["mode"]) {
        "USDC_ONLY" => mode::USDC_ONLY,
        "XLM_ONLY" => mode::XLM_ONLY,
        _ => mode::MIXED,
    };
    let setup = Setup {
        mode: mode_,
        allow_priced: s["allowPricedDeposit"].as_bool().unwrap(),
        now: time(&initial["now"]),
        min_first: [num(&initial["minFirst"][0]), num(&initial["minFirst"][1])],
        // Every position the scenario can hold; the terms name the rules.
        pools: initial["pools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| (text(&p["id"]).to_string(), asset(&p["asset"])))
            .chain(
                initial["terms"]["pools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| (text(&r["pool"]).to_string(), asset(&r["asset"]))),
            )
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect(),
        members: crate::asset_world::MEMBERS
            .iter()
            .map(|m| m.to_string())
            .collect(),
        wasm: false,
        deploy: None,
        host: None,
    };
    let w = World::new(&setup);
    // The model's first terms were activated at time 0.
    w.at(0);
    w.adopt("mandate-1", &terms(&initial["terms"]));
    w.at(setup.now);
    feeds(&w, &initial["feeds"]);
    w
}

/// The model's intent id is `member|receiver|nonce`; the contract hashes their XDR.
fn intent_id(w: &World, id: &str) -> soroban_sdk::BytesN<32> {
    use soroban_sdk::{xdr::ToXdr, Bytes};
    let mut parts = id.split('|');
    let mut b: Bytes = w.addr(parts.next().unwrap()).to_xdr(&w.env);
    b.append(&w.addr(parts.next().unwrap()).to_xdr(&w.env));
    let nonce = bytes(&w.env, parts.next().unwrap());
    b.append(&Bytes::from_array(&w.env, &nonce.to_array()));
    w.env.crypto().sha256(&b).into()
}

fn environment(w: &World, a: &Value) {
    if let Some(pool) = a.get("pool") {
        let (pool, asset) = (text(pool), asset(&a["asset"]));
        if let Some(rate) = a.get("rate") {
            w.pool(pool)
                .set_rates(&w.token(asset), &num(rate), &num(rate));
        } else if let Some(cash) = a.get("liquidity") {
            let at = w.pools[pool].clone();
            let have = w.balance(asset, &at);
            if have > num(cash) {
                w.burn_from(asset, &at, have - num(cash));
            } else {
                w.mint(asset, &at, num(cash) - have);
            }
        } else {
            w.break_reserve(pool, asset);
        }
    } else if let Some(now) = a.get("now") {
        w.at(time(now));
        feeds(w, &a["feeds"]);
    } else if let Some(change) = a.get("balanceChange") {
        let (asset, change) = (asset(&a["asset"]), num(change));
        if change > 0 {
            w.mint(asset, &w.vault, change);
        } else {
            w.burn_from(asset, &w.vault, -change);
        }
    } else if let Some(who) = a.get("blocked") {
        w.block(&w.addr(text(who)));
    } else if let Some(who) = a.get("unblocked") {
        w.unblock(&w.addr(text(who)));
    } else {
        // The model sets the wallet; here the address is new and empty.
        w.mint(USDC, &w.addr(text(&a["wallet"])), num(&a["usdc"]));
    }
}

fn pair(a: i128, b: i128) -> Value {
    json!([a.to_string(), b.to_string()])
}

/// The call's result in the vectors' shape.
fn call(w: &World, tokens: &Value, op: &str, a: &Value) -> Result<Value, &'static str> {
    // The agent's steps name the token contract, listed as `[usdc, xlm]`.
    let token_asset = |named: &Value| {
        let at = tokens.as_array().unwrap().iter().position(|t| t == named);
        u32::try_from(at.unwrap_or_else(|| panic!("unknown token {named}"))).unwrap()
    };
    let v = w.v();
    let env = &w.env;
    let id = |s: &Value| bytes(env, text(s));
    let who = |s: &Value| w.addr(text(s));
    let one = |x: i128| Value::String(x.to_string());
    match op {
        "deposit" => outcome(v.try_deposit(
            &who(&a["payer"]),
            &who(&a["member"]),
            &asset(&a["asset"]),
            &num(&a["amount"]),
            &num(&a["minShares"]),
            &w.hash(text(&a["mandateHash"])),
            &time(&a["deadline"]),
            &id(&a["opId"]),
            &a["allowPriced"].as_bool().unwrap(),
        ))
        .map(one),
        "deposit_ratio" => outcome(v.try_deposit_ratio(
            &who(&a["payer"]),
            &who(&a["member"]),
            &num(&a["maxIn"][0]),
            &num(&a["maxIn"][1]),
            &num(&a["minShares"]),
            &w.hash(text(&a["mandateHash"])),
            &time(&a["deadline"]),
            &id(&a["opId"]),
        ))
        .map(|(s, u, x)| json!({ "shares": s.to_string(), "take": pair(u, x) })),
        "redeem_in_kind" => {
            let mut forfeit = Vec::new(env);
            for leg in a["forfeit"].as_array().unwrap() {
                forfeit.push_back(match text(leg) {
                    "FREE_USDC" => Leg::Free(USDC),
                    "FREE_XLM" => Leg::Free(XLM),
                    "RESERVED_USDC" => Leg::Reserved(USDC),
                    "RESERVED_XLM" => Leg::Reserved(XLM),
                    pool => {
                        let (name, asset) = pool.split_once('/').unwrap();
                        Leg::Pool(w.pools[name].clone(), asset.parse().unwrap())
                    }
                });
            }
            outcome(v.try_redeem_in_kind(
                &who(&a["member"]),
                &num(&a["shares"]),
                &num(&a["minOut"][0]),
                &num(&a["minOut"][1]),
                &forfeit,
                &id(&a["opId"]),
            ))
            .map(|(u, x)| pair(u, x))
        }
        "request_redeem" => {
            let r = &a["request"];
            outcome(v.try_request_redeem(
                &who(&a["member"]),
                &num(&r["shares"]),
                &num(&r["minOut"][0]),
                &num(&r["minOut"][1]),
                &time(&r["deadline"]),
                &id(&r["id"]),
            ))
            .map(|_| Value::Null)
        }
        "process_redemption" => {
            outcome(v.try_process_redemption(&who(&a["member"]), &id(&a["id"])))
                .map(|(u, x)| pair(u, x))
        }
        "unwind_for_exit" => outcome(v.try_unwind_for_exit(
            &who(&a["member"]),
            &id(&a["id"]),
            &w.pools[text(&a["pool"])],
            &asset(&a["asset"]),
        ))
        .map(one),
        "release_excess" => outcome(v.try_release_excess(&who(&a["member"]), &id(&a["id"])))
            .map(|(u, x)| pair(u, x)),
        "cancel_redeem" => {
            outcome(v.try_cancel_redeem(&who(&a["caller"]), &who(&a["member"]), &id(&a["id"])))
                .map(|_| Value::Null)
        }
        "supply" | "withdraw" => {
            let asset = token_asset(&a["asset"]);
            let act = if op == "supply" {
                action::SUPPLY
            } else {
                action::WITHDRAW
            };
            let mut t = w.ticket(act, &w.pools[text(&a["pool"])], asset, num(&a["amount"]));
            t.min_effect = num(&a["minEffect"]);
            w.exec(&t).map(one)
        }
        "expense" => {
            let asset = token_asset(&a["asset"]);
            let t = w.ticket(action::EXPENSE, &w.addr("payee"), asset, num(&a["amount"]));
            w.exec(&t).map(one)
        }
        "pay_out_former" => outcome(v.try_pay_out_former(&who(&a["caller"]), &who(&a["holder"])))
            .map(|(u, x)| pair(u, x)),
        "propose" => w
            .propose(
                text(&a["member"]),
                text(&a["terms"]["hash"]),
                &terms(&a["terms"]),
                time(&a["approvalDeadline"]),
            )
            .map(|_| Value::Null),
        "approve" => outcome(
            w.m()
                .try_approve(&who(&a["member"]), &w.hash(text(&a["hash"]))),
        )
        .map(|_| Value::Null),
        "activate" => outcome(w.m().try_activate(&w.hash(text(&a["hash"])))).map(|_| Value::Null),
        "pause" => outcome(w.m().try_pause(&who(&a["member"]))).map(|_| Value::Null),
        "register_intent" => {
            let i = &a["intent"];
            let intent = Intent {
                id: intent_id(w, text(&i["id"])),
                member: who(&i["member"]),
                receiver: who(&i["receiver"]),
                max_amount: num(&i["maxAmount"]),
                min_shares: num(&i["minShares"]),
                mandate_hash: w.hash(text(&i["mandateHash"])),
                expires_at: time(&i["expiresAt"]),
            };
            outcome(v.try_register_intent(&intent, &id(&a["nonce"]), &num(&a["minAmount"])))
                .map(|_| Value::Null)
        }
        "cancel_intent" => {
            outcome(v.try_cancel_intent(&who(&a["member"]), &intent_id(w, text(&a["id"]))))
                .map(|_| Value::Null)
        }
        "deposit_from" => outcome(v.try_deposit_from(
            &who(&a["receiver"]),
            &intent_id(w, text(&a["id"])),
            &num(&a["amount"]),
        ))
        .map(one),
        "intent_live" => Ok(Value::Bool(v.intent_live(&intent_id(w, text(&a["id"]))))),
        other => panic!("unknown step {other}"),
    }
}

/// The state in the vectors' shape.
fn state(w: &World, positions: &Map<std::string::String, Value>) -> Value {
    let book = w.v().book();
    let active = w.m().active().unwrap();
    let mut shares = Map::new();
    for h in w.v().holders() {
        shares.insert(w.name(&h), Value::String(w.v().shares(&h).to_string()));
    }
    let mut b_tokens = Map::new();
    for key in positions.keys() {
        let (pool, asset) = key.split_once('/').unwrap();
        let asset: u32 = asset.parse().unwrap();
        b_tokens.insert(
            format!("{pool}/{asset}"),
            Value::String(w.b_tokens(pool, asset).to_string()),
        );
    }
    let priced: std::vec::Vec<Value> = w
        .v()
        .priced()
        .iter()
        .map(|e| {
            json!({ "at": e.at.to_string(), "member": w.name(&e.member), "value": e.value.to_string(),
                    "ppm": e.ppm.to_string() })
        })
        .collect();
    let mut spent = [0i128; 2];
    for id in w.leases.borrow().iter() {
        let l = w.a().lease(id).unwrap();
        spent[l.asset as usize] += l.spent;
    }
    let mandate = w
        .hashes
        .borrow()
        .iter()
        .find(|(_, h)| **h == active.hash)
        .map(|(n, _)| n.clone())
        .unwrap();
    let mut approved: std::vec::Vec<std::string::String> = ["alice", "bob", "carol", "dave"]
        .into_iter()
        .filter(|m| {
            let one = soroban_sdk::vec![&w.env, w.addr(m)];
            w.m().all_approved(&one)
        })
        .map(str::to_string)
        .collect();
    approved.sort();
    json!({
        "approved": approved,
        "activatedAt": w.m().consent(&w.addr("alice")).active_since.to_string(),
        "free": pair(book.free.get_unchecked(0), book.free.get_unchecked(1)),
        "balance": pair(w.balance(USDC, &w.vault), w.balance(XLM, &w.vault)),
        "earmarked": pair(book.earmarked.get_unchecked(0), book.earmarked.get_unchecked(1)),
        "totalShares": book.total_shares.to_string(),
        "locked": book.locked.to_string(),
        "shares": shares,
        "bTokens": b_tokens,
        "priced": priced,
        "pricedLifePpm": book.priced_life_ppm.to_string(),
        "agentSpent": pair(spent[0], spent[1]),
        "paused": active.paused,
        "mandate": mandate,
    })
}

/// The model's refusals that are the token's or a broken pool's own error here.
fn same(expected: &str, got: &str) -> bool {
    match expected {
        "InsufficientFunds" | "TransferFailed" => got == "token",
        "PoolUnreadable" => got == "trap" || got == "token",
        e => e == got,
    }
}

#[test]
fn every_vector_step_gives_the_models_result_and_state() {
    let file: Value = serde_json::from_str(include_str!(
        "../../../packages/capital/vectors/asset-vault.json"
    ))
    .unwrap();
    let mut differences = std::vec::Vec::new();
    let mut steps = 0;
    for s in file["scenarios"].as_array().unwrap() {
        let name = text(&s["name"]);
        let w = world(s);
        for (i, step) in s["steps"].as_array().unwrap().iter().enumerate() {
            let (op, args) = (text(&step["op"]), &step["args"]);
            steps += 1;
            let got = if op == "environment" {
                environment(&w, args);
                None
            } else {
                Some(call(&w, &s["initial"]["tokens"], op, args))
            };
            let at = format!("{name} step {i} {op}");
            match (step.get("error"), got) {
                (Some(e), Some(Err(g))) if same(text(e), g) => {}
                (None, Some(Ok(g))) if g == step["out"] => {}
                (None, None) => {}
                (e, g) => differences.push(format!(
                    "{at}: model {:?} {:?}, contract {g:?}",
                    e,
                    step.get("out")
                )),
            }
            let after = state(&w, step["after"]["bTokens"].as_object().unwrap());
            for (key, want) in step["after"].as_object().unwrap() {
                if &after[key] != want {
                    differences.push(format!("{at}: {key} model {want} contract {}", after[key]));
                }
            }
            if differences.len() > 12 {
                panic!("{}", differences.join("\n"));
            }
        }
    }
    assert!(differences.is_empty(), "{}", differences.join("\n"));
    println!("{steps} vector steps matched");
}
