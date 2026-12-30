//! Seeded model-state test over the real contracts with `FixturePool` as the venue.

use soroban_sdk::token::StellarAssetClient;
use sync_common::{action, Lease};
use sync_tests::*;

const SEED: u64 = 0x5EED_2026_1223_0001;
const OPS: u32 = 6_000;
/// Atoms a claim may move from pool share rounding and floor division (rates stay below 3.0).
const DUST: i128 = 8;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn upto(&mut self, max: i128) -> i128 {
        if max <= 0 {
            0
        } else if self.below(8) == 0 {
            max
        } else {
            1 + (self.next() as i128) % max
        }
    }
}

/// A lease under the root, for the lease operations.
struct Child {
    id: u64,
    parent: u64,
    closed: bool,
}

struct Model {
    donated: i128,
    deposited: Vec<i128>,
    paid: Vec<i128>,
    requests: Vec<(u64, usize, i128)>,
    root: u64,
    leases: Vec<Child>,
}

/// Cash earmarked across all pending requests.
fn earmarked(h: &H, m: &Model) -> i128 {
    m.requests
        .iter()
        .map(|r| h.v().request(&r.0).unwrap().earmarked)
        .sum()
}

fn lease(h: &H, id: u64) -> Lease {
    h.a().lease(&id).unwrap()
}

fn claims(h: &H) -> Vec<i128> {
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
}

fn check(h: &H, m: &Model) {
    let v = h.val();
    let shares: Vec<i128> = h.members.iter().map(|a| h.v().shares(a)).collect();
    let locked: Vec<i128> = h.members.iter().map(|a| h.v().locked(a)).collect();
    for i in 0..h.members.len() {
        assert!(shares[i] >= 0 && locked[i] >= 0 && locked[i] <= shares[i]);
        let pending: i128 = m.requests.iter().filter(|r| r.1 == i).map(|r| r.2).sum();
        assert_eq!(pending, locked[i]);
    }
    assert_eq!(shares.iter().sum::<i128>(), v.total_shares);
    // Cash conservation: everything in the vault is tracked or was donated.
    assert_eq!(h.balance(&h.vault), v.idle + m.donated);
    assert!(v.idle >= 0 && v.positions >= 0 && v.nav >= 0);
    assert_eq!(v.nav, v.idle + v.positions);
    assert!(claims(h).iter().sum::<i128>() <= v.nav);
    assert!(v.reserved_exits <= v.nav);
    // Earmarks never exceed tracked cash, and no request holds more than was withdrawn for it.
    assert!(earmarked(h, m) <= v.idle);
    for r in &m.requests {
        assert!(h.v().request(&r.0).unwrap().earmarked >= 0);
    }
    // Lease budget: what a parent reserves is exactly its unsettled children.
    for parent in std::iter::once(m.root).chain(m.leases.iter().map(|c| c.id)) {
        let p = lease(h, parent);
        let held: i128 = m
            .leases
            .iter()
            .filter(|c| c.parent == parent && !c.closed)
            .map(|c| lease(h, c.id).budget)
            .sum();
        assert_eq!(p.reserved, held);
        assert!(p.spent >= 0 && p.reserved + p.spent <= p.budget);
    }
}

#[test]
fn p04_t04_model_state_random_operations() {
    let h = H::with(Opts {
        members: 4,
        min_liquid_bps: 500,
        max_exposure_bps: 10_000,
        max_action: i128::MAX / 4,
        max_period_spend: i128::MAX / 4,
        agent_budget: i128::MAX / 4,
        ..Opts::default()
    });
    let mut root = h.open_root();
    let mut version = 1;
    let mut rng = Rng(SEED);
    let mut model = Model {
        donated: 0,
        deposited: vec![0; 4],
        paid: vec![0; 4],
        requests: Vec::new(),
        root,
        leases: Vec::new(),
    };
    let (mut pool_gain_possible, mut counts) = (false, [0u32; 16]);

    for step in 0..OPS {
        let who = rng.below(4) as usize;
        let member = h.members[who].clone();
        let pool = if rng.below(2) == 0 {
            h.pool.clone()
        } else {
            h.pool2.clone()
        };
        let op = rng.below(16) as usize;
        let before = claims(&h);
        // Members whose claim this operation may legitimately lower.
        let mut exempt: Option<usize> = None;
        let mut market = false;
        match op {
            0 => {
                let amount = MIN_FIRST + rng.upto(500 * UNIT);
                if h.balance(&member) >= amount {
                    let q = h.quote();
                    let r = h.try_deposit(&member, amount, 0, &h.key(), &h.hash(), &q);
                    if let Ok(Ok(_)) = r {
                        model.deposited[who] += amount;
                        counts[op] += 1;
                    } else {
                        // Only refusals that mint nothing are acceptable.
                        let c = code(r);
                        assert!(c == 312 || c == 313, "step {step}: deposit {c}");
                    }
                }
            }
            1 | 2 => {
                // Market gain or loss; bounded so rates stay between 0.5 and 3.
                market = true;
                let rate = sync_tests::FixturePoolClient::new(&h.env, &pool)
                    .get_reserve(&h.asset)
                    .data
                    .b_rate;
                let bps = 1 + rng.below(300) as i128;
                if op == 1 && rate < 2_900_000_000_000 {
                    h.move_rate(&pool, bps);
                    pool_gain_possible = true;
                    counts[op] += 1;
                } else if op == 2 && rate > 520_000_000_000 {
                    h.move_rate(&pool, -bps);
                    counts[op] += 1;
                }
            }
            3 => {
                let free = h.v().shares(&member) - h.v().locked(&member);
                let shares = rng.upto(free);
                if shares > 0 {
                    let id = h.request(&member, shares);
                    model.requests.push((id, who, shares));
                    counts[op] += 1;
                }
            }
            4 => {
                if !model.requests.is_empty() {
                    let k = rng.below(model.requests.len() as u64) as usize;
                    let (id, owner, _) = model.requests[k];
                    h.cancel(&h.members[owner].clone(), id);
                    model.requests.remove(k);
                    counts[op] += 1;
                }
            }
            5 | 6 => {
                if !model.requests.is_empty() {
                    let k = rng.below(model.requests.len() as u64) as usize;
                    let (id, owner, shares) = model.requests[k];
                    let m = h.members[owner].clone();
                    if op == 6 {
                        let _ = h.try_unwind(&m, id, &pool);
                    }
                    let others = earmarked(&h, &model) - h.v().request(&id).unwrap().earmarked;
                    let v = h.val();
                    let bal = h.balance(&m);
                    h.no_auth();
                    match h.v().try_execute_redeem(&id) {
                        Ok(Ok(payout)) => {
                            assert!(payout <= v.nav && payout <= v.idle - others);
                            assert_eq!(payout, shares * v.nav / v.total_shares);
                            assert_eq!(h.balance(&m), bal + payout);
                            model.paid[owner] += payout;
                            model.requests.remove(k);
                            exempt = Some(owner);
                            counts[op] += 1;
                        }
                        r => {
                            let c = code(r);
                            assert!(c == 308 || c == 325 || c == 326, "step {step}: redeem {c}");
                            if c == 325 {
                                assert!(shares * v.nav / v.total_shares > v.idle - others);
                            }
                            assert_eq!(h.balance(&m), bal);
                        }
                    }
                }
            }
            7 => {
                // Donation to the vault or to a pool; neither changes anyone's claim.
                let amount = rng.upto(20 * UNIT);
                if h.balance(&h.outsider) >= amount {
                    let to_vault = rng.below(2) == 0;
                    let to = if to_vault {
                        h.vault.clone()
                    } else {
                        pool.clone()
                    };
                    h.donate(&h.outsider, &to, amount);
                    if to_vault {
                        model.donated += amount;
                    }
                    counts[op] += 1;
                }
            }
            8 => {
                let v = h.val();
                let amount = rng.upto(v.idle);
                if amount > 0 {
                    let act = if rng.below(2) == 0 {
                        action::SUPPLY
                    } else {
                        action::SUPPLY_COLLATERAL
                    };
                    let mut t = h.ticket(root, act, amount);
                    t.pool = pool.clone();
                    match h.try_exec(&t) {
                        Ok(Ok(_)) => counts[op] += 1,
                        r => {
                            let c = code(r);
                            // Liquid reserve, or an amount too small to mint a pool share.
                            assert!(c == 333 || c == 332 || c == 325, "step {step}: supply {c}");
                        }
                    }
                }
            }
            9 => {
                let p = h.v().position(&pool);
                let (act, held) = if rng.below(2) == 0 {
                    (action::WITHDRAW, p.supply)
                } else {
                    (action::WITHDRAW_COLLATERAL, p.collateral)
                };
                let cash = h.balance(&pool);
                let amount = rng.upto(held.min(cash));
                if amount > 0 {
                    let mut t = h.ticket(root, act, amount);
                    t.pool = pool.clone();
                    h.exec(&t);
                    counts[op] += 1;
                }
            }
            10 => {
                // An expired request is cancelled by anyone.
                if !model.requests.is_empty() && rng.below(4) == 0 {
                    h.advance(1_001);
                    for (id, owner, _) in std::mem::take(&mut model.requests) {
                        h.no_auth();
                        h.v().cancel_redeem(&h.members[owner].clone(), &id);
                        counts[op] += 1;
                    }
                }
            }
            11 => {
                if !model.requests.is_empty() {
                    let k = rng.below(model.requests.len() as u64) as usize;
                    let (id, _, shares) = model.requests[k];
                    let held = h.v().request(&id).unwrap().earmarked;
                    let v = h.val();
                    let claim = shares * v.nav / v.total_shares;
                    h.no_auth();
                    assert_eq!(h.v().release_excess(&id), (held - buffered(claim)).max(0));
                    counts[op] += 1;
                }
            }
            12 if model.leases.len() < 6 => {
                // Delegate from the root or from a child of it.
                let parents: Vec<u64> = std::iter::once(root)
                    .chain(
                        model
                            .leases
                            .iter()
                            .filter(|c| c.parent == root)
                            .map(|c| c.id),
                    )
                    .collect();
                let parent = parents[rng.below(parents.len() as u64) as usize];
                let p = lease(&h, parent);
                let free = p.budget - p.reserved - p.spent;
                let pools = soroban_sdk::vec![&h.env, h.pool.clone()];
                let agent = h.agent.clone();
                let r = h.try_child(
                    &agent,
                    parent,
                    &agent,
                    action::SUPPLY,
                    &pools,
                    500 * UNIT,
                    rng.upto(free.min(2_000 * UNIT)),
                    p.expires_at - 1,
                );
                if let Ok(Ok(id)) = r {
                    model.leases.push(Child {
                        id,
                        parent,
                        closed: false,
                    });
                    counts[op] += 1;
                }
            }
            13 => {
                if !model.leases.is_empty() {
                    let k = rng.below(model.leases.len() as u64) as usize;
                    let (id, closed) = (model.leases[k].id, model.leases[k].closed);
                    let who = h.members[who].clone();
                    if rng.below(2) == 0 {
                        let dead = lease(&h, id).revoked;
                        h.auth(
                            &who,
                            &h.authority,
                            "revoke",
                            soroban_sdk::IntoVal::into_val(&(who.clone(), id), &h.env),
                        );
                        match h.a().try_revoke(&who, &id) {
                            Ok(Ok(())) => assert!(!dead),
                            r => assert!(dead && code(r) == 213),
                        }
                    } else {
                        let open = model.leases.iter().any(|c| c.parent == id && !c.closed);
                        h.auth(
                            &who,
                            &h.authority,
                            "close",
                            soroban_sdk::IntoVal::into_val(&(who.clone(), id), &h.env),
                        );
                        match h.a().try_close(&who, &id) {
                            Ok(Ok(())) => {
                                assert!(!closed && !open);
                                model.leases[k].closed = true;
                            }
                            r => {
                                let c = code(r);
                                assert!(
                                    (closed && c == 213) || (open && c == 214),
                                    "step {step}: close {c}"
                                );
                            }
                        }
                    }
                    counts[op] += 1;
                }
            }
            14 => {
                // Spend through a delegated lease.
                if !model.leases.is_empty() {
                    let k = rng.below(model.leases.len() as u64) as usize;
                    let amount = rng.upto(h.val().idle.min(100 * UNIT));
                    let mut t = h.ticket(model.leases[k].id, action::SUPPLY, amount);
                    t.pool = h.pool.clone();
                    if amount > 0 {
                        match h.try_exec(&t) {
                            Ok(Ok(_)) => counts[op] += 1,
                            r => {
                                let c = code(r);
                                assert!(
                                    [208, 211, 325, 332, 333].contains(&c),
                                    "step {step}: child supply {c}"
                                );
                            }
                        }
                    }
                }
            }
            _ => {
                // A member stops the agent; a new version resumes it with a new root lease.
                if rng.below(20) == 0 {
                    h.revoke(&member);
                    let t = h.ticket(root, action::SUPPLY, UNIT);
                    assert_eq!(code(h.try_exec(&t)), 204);
                    version += 1;
                    h.activate(&h.params(version));
                    root = h.open_root();
                    model.root = root;
                    model.leases.clear();
                    counts[op] += 1;
                }
            }
        }
        check(&h, &model);
        if !market {
            let after = claims(&h);
            for i in 0..4 {
                if Some(i) != exempt {
                    assert!(
                        after[i] >= before[i] - DUST,
                        "step {step} op {op}: member {i} claim {} -> {}",
                        before[i],
                        after[i]
                    );
                }
            }
        }
        if step % 500 == 499 {
            // Keep the mandate, agent and request deadlines comfortably in range.
            h.advance(100);
        }
    }

    for (i, n) in counts.iter().enumerate() {
        assert!(*n > 10, "operation {i} ran only {n} times");
    }
    assert!(pool_gain_possible);

    // Everyone leaves: cancel, request everything, unwind and redeem.
    for (id, owner, _) in std::mem::take(&mut model.requests) {
        h.cancel(&h.members[owner].clone(), id);
    }
    h.env.mock_all_auths();
    for p in [&h.pool, &h.pool2] {
        // The pool is solvent for the final exit even after random gains.
        StellarAssetClient::new(&h.env, &h.asset).mint(p, &(1_000_000 * UNIT));
    }
    h.env.set_auths(&[]);
    for i in 0..4 {
        let m = h.members[i].clone();
        let shares = h.v().shares(&m);
        if shares == 0 {
            continue;
        }
        let id = h.request(&m, shares);
        for p in [h.pool.clone(), h.pool2.clone()] {
            let _ = h.try_unwind(&m, id, &p);
        }
        model.paid[i] += h.redeem(id);
    }
    let v = h.val();
    assert_eq!(v.total_shares, 0);
    assert!(v.nav <= 100, "residual dust {}", v.nav);
    assert_eq!(h.balance(&h.vault), v.idle + model.donated);
    println!("seed {SEED:#x}, {OPS} steps, executed per operation {counts:?}");
}
