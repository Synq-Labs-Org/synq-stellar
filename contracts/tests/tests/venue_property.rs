//! Seeded model-state test with venue positions beside Blend positions. LOCAL_UNIT.

use soroban_sdk::{
    token::{StellarAssetClient, TokenClient},
    Address, IntoVal, Vec,
};
use sync_common::{action, PoolRule};
use sync_group_vault::in_kind::ReceiptAmount;
use sync_tests::venue_fixture::*;
use sync_tests::*;

const SEED: u64 = 0x5EED_2026_1223_0002;
const OPS: u32 = 3_000;
/// Atoms a claim may move from rounding (prices stay below 3.0).
const DUST: i128 = 8;

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
    fn upto(&mut self, max: i128) -> i128 {
        if max <= 0 {
            0
        } else if self.below(8) == 0 {
            max
        } else {
            1 + (self.below(u64::MAX) as i128) % max
        }
    }
}

#[test]
fn venue_model_state_random_operations() {
    let h = H::with(Opts {
        members: 4,
        min_liquid_bps: 500,
        max_exposure_bps: 10_000,
        max_action: i128::MAX / 4,
        max_period_spend: i128::MAX / 4,
        agent_budget: i128::MAX / 4,
        activate: false,
        ..Opts::default()
    });
    let venues = [
        deploy(&h.env, &h.vault, &h.asset),
        deploy(&h.env, &h.vault, &h.asset),
    ];
    let mut all = [
        venues[0].clone(),
        venues[1].clone(),
        h.pool.clone(),
        h.pool2.clone(),
    ];
    all.sort();
    let mut p = h.params(1);
    let mut rules = Vec::new(&h.env);
    for pool in all {
        rules.push_back(PoolRule {
            wasm_hash: h.wasm_hash(&pool),
            pool,
            max_exposure_bps: 10_000,
        });
    }
    p.pools = rules;
    h.activate(&p);
    let root = h.open_root();
    let venue = |v: &Address| FixtureVenueClient::new(&h.env, v);
    let receipt = |v: &Address| TokenClient::new(&h.env, &venue(v).receipt());
    let held = |v: &Address| h.v().venue_position(v).map_or(0, |p| p.held);
    let mint = |token: &Address, to: &Address, amount: i128| {
        h.env.mock_all_auths();
        StellarAssetClient::new(&h.env, token).mint(to, &amount);
        h.env.set_auths(&[]);
    };

    let mut rng = Rng(SEED);
    let mut donated = 0i128;
    let mut donated_receipts = [0i128; 2];
    let mut requests: std::vec::Vec<(u64, usize, i128)> = std::vec::Vec::new();
    let mut counts = [0u32; 12];
    let mut unwinds = 0u32;
    let claims = || -> std::vec::Vec<i128> {
        let v = h.val();
        h.members
            .iter()
            .map(|m| {
                if v.total_shares == 0 {
                    0
                } else {
                    h.v().shares(m) * v.nav / v.total_shares
                }
            })
            .collect()
    };

    for step in 0..OPS {
        let who = rng.below(4) as usize;
        let member = h.members[who].clone();
        let k = rng.below(2) as usize;
        let ven = venues[k].clone();
        let op = rng.below(12) as usize;
        let before = claims();
        let mut exempt = None;
        let mut market = false;
        match op {
            0 => {
                let amount = MIN_FIRST + rng.upto(500 * UNIT);
                if h.balance(&member) >= amount {
                    let q = h.quote();
                    match h.try_deposit(&member, amount, 0, &h.key(), &h.hash(), &q) {
                        Ok(Ok(_)) => counts[op] += 1,
                        r => assert!(matches!(code(r), 312 | 313), "step {step}"),
                    }
                }
            }
            // Venue gain or loss.
            1 | 2 => {
                market = true;
                let price = venue(&ven).price();
                let step_by = price * (1 + rng.below(300) as i128) / 10_000;
                if op == 1 && price < 3 * ONE {
                    venue(&ven).set_price(&(price + step_by));
                    mint(&h.asset, &venue(&ven).reserve(), 100_000 * UNIT);
                    counts[op] += 1;
                } else if op == 2 && price > ONE / 2 {
                    venue(&ven).set_price(&(price - step_by));
                    counts[op] += 1;
                }
            }
            3 => {
                let free = h.v().shares(&member) - h.v().locked(&member);
                let shares = rng.upto(free);
                if shares > 0 {
                    requests.push((h.request(&member, shares), who, shares));
                    counts[op] += 1;
                }
            }
            4 => {
                if !requests.is_empty() {
                    let (id, owner, _) = requests.remove(rng.below(requests.len() as u64) as usize);
                    h.cancel(&h.members[owner].clone(), id);
                    counts[op] += 1;
                }
            }
            5 => {
                if !requests.is_empty() {
                    let i = rng.below(requests.len() as u64) as usize;
                    let (id, owner, shares) = requests[i];
                    let m = h.members[owner].clone();
                    // Sometimes through a venue that is slow to pay.
                    if rng.below(3) == 0 {
                        let mut b = Behaviour::honest();
                        b.max_exit = rng.upto(100 * UNIT);
                        venue(&ven).set_behaviour(&b);
                    }
                    if h.try_unwind(&m, id, &ven).is_ok_and(|r| r.is_ok()) {
                        unwinds += 1;
                    }
                    venue(&ven).set_behaviour(&Behaviour::honest());
                    let v = h.val();
                    let bal = h.balance(&m);
                    h.no_auth();
                    match h.v().try_execute_redeem(&id) {
                        Ok(Ok(payout)) => {
                            assert_eq!(payout, shares * v.nav / v.total_shares);
                            assert_eq!(h.balance(&m), bal + payout);
                            requests.remove(i);
                            exempt = Some(owner);
                            counts[op] += 1;
                        }
                        r => assert!(matches!(code(r), 325 | 326 | 308), "step {step}"),
                    }
                }
            }
            6 => {
                let amount = rng.upto(20 * UNIT);
                if amount > 0 {
                    if rng.below(2) == 0 {
                        mint(&h.asset, &h.vault, amount);
                        donated += amount;
                    } else {
                        mint(&venue(&ven).receipt(), &h.vault, amount);
                        donated_receipts[k] += amount;
                    }
                    counts[op] += 1;
                }
            }
            7 | 8 => {
                let amount = rng.upto(h.val().idle);
                if amount > 0 {
                    // Venue entries, and now and then one with slippage inside the bound.
                    let mut b = Behaviour::honest();
                    if op == 8 {
                        b.deliver_bps = 9_600;
                        market = true;
                    }
                    venue(&ven).set_behaviour(&b);
                    let mut t = h.ticket(root, action::ENTER, amount);
                    t.pool = ven.clone();
                    match h.try_exec(&t) {
                        Ok(Ok(_)) => counts[op] += 1,
                        // Liquid reserve, an amount too small for one receipt, too coarse for the
                        // deviation bound, or cash that a pending exit has earmarked.
                        r => {
                            let c = code(r);
                            assert!(
                                matches!(c, 333 | 314 | 353) || (c == 325 && !requests.is_empty()),
                                "step {step}: enter {c}"
                            );
                        }
                    }
                    venue(&ven).set_behaviour(&Behaviour::honest());
                }
            }
            9 => {
                let amount = rng.upto(venue(&ven).value(&held(&ven)));
                if amount > 0 {
                    let mut t = h.ticket(root, action::EXIT, amount);
                    t.pool = ven.clone();
                    match h.try_exec(&t) {
                        Ok(Ok(got)) => {
                            assert!(got + DUST >= amount);
                            counts[op] += 1;
                        }
                        r => panic!("step {step}: exit {}", code(r)),
                    }
                }
            }
            // Leave in kind, sometimes everything.
            10 => {
                let free = h.v().shares(&member) - h.v().locked(&member);
                let shares = rng.upto(free);
                let mut wants = Vec::new(&h.env);
                for ven in venues.iter() {
                    if let Some(p) = h.v().venue_position(ven) {
                        wants.push_back(ReceiptAmount {
                            receipt: p.receipt,
                            amount: 0,
                        });
                    }
                }
                if shares > 0 {
                    let none = Vec::new(&h.env);
                    h.auth(
                        &member,
                        &h.vault,
                        "redeem_in_kind",
                        (member.clone(), shares, 0i128, wants.clone(), none.clone())
                            .into_val(&h.env),
                    );
                    match h
                        .v()
                        .try_redeem_in_kind(&member, &shares, &0, &wants, &none)
                    {
                        Ok(Ok(_)) => {
                            exempt = Some(who);
                            counts[op] += 1;
                        }
                        r => assert!(r.is_err_and(|e| e.is_ok_and(|e| e.get_code() == 326))),
                    }
                }
            }
            // The Blend double beside the venues.
            _ => {
                let supply = h.v().position(&h.pool).supply;
                let (act, max) = if rng.below(2) == 0 {
                    (action::SUPPLY, h.val().idle)
                } else {
                    (action::WITHDRAW, supply)
                };
                let amount = rng.upto(max);
                if amount > 0 {
                    match h.try_exec(&h.ticket(root, act, amount)) {
                        Ok(Ok(_)) => counts[op] += 1,
                        r => {
                            let c = code(r);
                            assert!(
                                matches!(c, 332 | 333) || (c == 325 && !requests.is_empty()),
                                "step {step}: pool {c}"
                            );
                        }
                    }
                }
            }
        }

        let v = h.val();
        assert_eq!(h.balance(&h.vault), v.idle + donated, "step {step}");
        let earmarked: i128 = requests
            .iter()
            .map(|r| h.v().request(&r.0).unwrap().earmarked)
            .sum();
        assert!(earmarked <= v.idle, "step {step}: {earmarked} > {}", v.idle);
        let mut positions = h.v().position(&h.pool).supply;
        for (i, ven) in venues.iter().enumerate() {
            assert_eq!(
                receipt(ven).balance(&h.vault),
                held(ven) + donated_receipts[i]
            );
            assert_eq!(receipt(ven).balance(ven), 0);
            assert_eq!(h.balance(ven), 0);
            positions += venue(ven).value(&held(ven));
        }
        assert_eq!((v.positions, v.nav), (positions, v.idle + positions));
        assert!(claims().iter().sum::<i128>() <= v.nav);
        if !market {
            for (i, after) in claims().iter().enumerate() {
                if Some(i) != exempt {
                    assert!(*after >= before[i] - DUST, "step {step} op {op} member {i}");
                }
            }
        }
        if step % 500 == 499 {
            h.advance(100);
        }
    }
    for (i, n) in counts.iter().enumerate() {
        assert!(*n > 20, "operation {i} ran only {n} times");
    }

    assert!(unwinds > 10, "only {unwinds} unwinds");

    // Everyone leaves without the agent.
    for (id, owner, _) in std::mem::take(&mut requests) {
        h.cancel(&h.members[owner].clone(), id);
    }
    h.pause(&h.members[0]);
    for i in 0..4 {
        let m = h.members[i].clone();
        let shares = h.v().shares(&m);
        if shares == 0 {
            continue;
        }
        let id = h.request(&m, shares);
        for p in [&venues[0], &venues[1], &h.pool] {
            let _ = h.try_unwind(&m, id, p);
        }
        h.redeem(id);
    }
    let v = h.val();
    assert_eq!(v.total_shares, 0);
    assert!(v.nav <= 100, "residual dust {}", v.nav);
    println!("seed {SEED:#x}, {OPS} steps, executed per operation {counts:?}");
}
