//! What the server refuses before signing, asked of the contracts as if it had signed. LOCAL_UNIT: the local Soroban
//! host and its token contracts, with a fixture in place of the Blend pool. `mock_all_auths` stands for a valid agent
//! signature.

#[allow(dead_code)]
#[path = "../../../../contracts/tests/tests/asset_world.rs"]
mod asset_world;

use asset_common::*;
use asset_world::*;
use soroban_sdk::testutils::Address as _;
use soroban_sdk::Address;
use sync_tests::UNIT;

/// One USDC group with shares, and limits the server would also hold.
fn world(pools: &[&str]) -> (World, Terms) {
    let mut setup = Setup::new(mode::USDC_ONLY);
    setup.pools = pools.iter().map(|p| (p.to_string(), USDC)).collect();
    let mut terms = Terms::new(mode::USDC_ONLY);
    terms.asset[0].max_action = 100 * UNIT;
    terms.asset[0].max_period_spend = 150 * UNIT;
    let mut w = World::new(&setup);
    let all = w.rules.clone();
    w.rules.truncate(2);
    w.adopt("mandate-1", &terms);
    w.rules = all;
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    (w, terms)
}

/// Everything an agent move could touch.
fn money(w: &World) -> Vec<i128> {
    let mut all = vec![w.balance(USDC, &w.vault), w.v().shares(&w.addr("alice"))];
    for m in MEMBERS {
        all.push(w.balance(USDC, &w.addr(m)));
        all.push(w.balance(XLM, &w.addr(m)));
    }
    all
}

fn refused(w: &World, t: &sync_common::Ticket, name: &str) {
    let before = money(w);
    assert_eq!(w.exec(t), Err(name));
    assert_eq!(money(w), before);
}

#[test]
fn a_move_inside_the_terms_costs_no_member_anything() {
    let (w, _) = world(&["p"]);
    let wallets = |w: &World| MEMBERS.map(|m| (w.balance(USDC, &w.addr(m)), w.balance(XLM, &w.addr(m))));
    let before = wallets(&w);
    w.supply("p", USDC, 50 * UNIT).unwrap();
    let mut out = w.ticket(action::WITHDRAW, &w.pools["p"], USDC, 20 * UNIT);
    out.min_effect = 20 * UNIT;
    assert_eq!(w.exec(&out), Ok(20 * UNIT));
    assert_eq!(wallets(&w), before);
}

#[test]
fn a_personal_or_merchant_transfer_is_refused() {
    let (w, _) = world(&["p"]);
    for to in [w.addr("alice"), w.addr("merchant")] {
        refused(&w, &w.ticket(action::EXPENSE, &to, USDC, UNIT), "PoolNotAllowed");
    }
    // An action number the lease does not carry.
    refused(&w, &w.ticket(4, &w.addr("merchant"), USDC, UNIT), "ActionNotAllowed");
}

#[test]
fn an_amount_over_a_cap_is_refused() {
    let (w, _) = world(&["p"]);
    refused(&w, &w.ticket(action::SUPPLY, &w.pools["p"], USDC, 101 * UNIT), "BadAmount");
    w.supply("p", USDC, 100 * UNIT).unwrap();
    refused(&w, &w.ticket(action::SUPPLY, &w.pools["p"], USDC, 51 * UNIT), "PeriodCap");
}

#[test]
fn a_spoofed_pool_token_vault_or_terms_is_refused() {
    let (w, _) = world(&["p"]);
    let good = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    let other = Address::generate(&w.env);
    let mut t = good.clone();
    t.pool = other.clone();
    refused(&w, &t, "PoolNotAllowed");
    t.pool = w.vault.clone();
    refused(&w, &t, "PoolNotAllowed");
    let mut t = good.clone();
    t.asset = other;
    refused(&w, &t, "BadAsset");
    t.asset = w.xlm.clone();
    refused(&w, &t, "BadAsset");
    let mut t = good.clone();
    t.mandate_hash = bytes(&w.env, "another");
    // The authority's codes StaleMandate (1015) and, below, NotHolder (1016) share the helper's name "authority".
    refused(&w, &t, "authority");
    let mut t = good.clone();
    t.agent = w.addr("alice");
    refused(&w, &t, "authority");
}

#[test]
fn a_third_open_position_is_refused() {
    let (w, terms) = world(&["p", "q", "r"]);
    // Positions are opened under the first two pools in the list, then the terms move to other pools.
    let first: Vec<String> = w.rules.iter().take(2).map(|(n, _)| n.clone()).collect();
    for name in &first {
        w.supply(name, USDC, 10 * UNIT).unwrap();
    }
    let mut w = w;
    let third = w.rules[2].clone();
    w.rules = vec![third.clone()];
    w.adopt("mandate-2", &terms);
    refused(&w, &w.ticket(action::SUPPLY, &w.pools[&third.0], USDC, UNIT), "TooManyPools");
}

#[test]
fn one_ticket_has_one_effect() {
    let (w, _) = world(&["p"]);
    let t = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    w.exec(&t).unwrap();
    refused(&w, &t, "NonceUsed");
}

#[test]
fn a_stopped_agent_moves_nothing_and_members_still_leave() {
    for stop in ["pause", "revoke"] {
        let (w, _) = world(&["p"]);
        w.supply("p", USDC, 50 * UNIT).unwrap();
        let t = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
        if stop == "pause" {
            w.m().pause(&w.addr("bob"));
            refused(&w, &t, "Paused");
        } else {
            w.m().revoke_agent(&w.addr("bob"));
            refused(&w, &t, "AgentRevoked");
        }
        let held = w.v().shares(&w.addr("alice"));
        w.exit("alice", held / 2).unwrap();
    }
}

#[test]
fn replaced_and_expired_terms_refuse_an_earlier_ticket() {
    let (w, terms) = world(&["p"]);
    let t = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    w.adopt("mandate-2", &terms);
    refused(&w, &t, "authority");
    let late = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    w.at(late.deadline + 1);
    refused(&w, &late, "DeadlinePassed");
}
