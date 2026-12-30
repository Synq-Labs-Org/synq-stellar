//! Tests for the fixes made after the independent review: each new guard, plus a search over share-price
//! attacks and every order of lease revocation and closing. `FixturePool` is the venue (unit evidence).

use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, vec, Address, IntoVal, Vec};
use sync_authority::Authority;
use sync_common::{action, MandateParams};
use sync_group_vault::{GroupVault, GroupVaultClient};
use sync_mandate::{Mandate, MandateClient};
use sync_tests::*;

fn two_members_supplied() -> (H, u64, Address, Address) {
    let h = H::new();
    let (a, b) = (h.members[0].clone(), h.members[1].clone());
    h.deposit(&a, 600 * UNIT);
    h.deposit(&b, 400 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 900 * UNIT));
    (h, root, a, b)
}

fn earmarked(h: &H, id: u64) -> i128 {
    h.v().request(&id).unwrap().earmarked
}

fn debt_vault() -> (H, u64) {
    let h = H::with(Opts {
        members: 1,
        debt_asset_is_base: Some(true),
        ..Opts::default()
    });
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));
    (h, root)
}

fn propose_code(h: &H, p: &MandateParams) -> u32 {
    h.auth(
        &h.members[0],
        &h.mandate,
        "propose",
        (h.members[0].clone(), p.clone()).into_val(&h.env),
    );
    code(h.m().try_propose(&h.members[0], p))
}

#[test]
fn earmark_is_released_by_execute_cancel_and_expiry() {
    for end in 0..3 {
        let (h, _, a, b) = two_members_supplied();
        let id = h.request(&a, 600 * UNIT);
        assert_eq!(earmarked(&h, id), 0);
        let got = buffered(600 * UNIT) - 100 * UNIT;
        assert_eq!(h.try_unwind(&a, id, &h.pool).unwrap().unwrap(), got);
        assert_eq!(earmarked(&h, id), got);
        // B sees only the free 100.
        let idb = h.request(&b, 101 * UNIT);
        h.no_auth();
        assert_eq!(code(h.v().try_execute_redeem(&idb)), 325);
        match end {
            0 => assert_eq!(h.redeem(id), 600 * UNIT),
            1 => h.cancel(&a, id),
            _ => {
                // A live request needs its owner; an expired one anyone may cancel, for its owner only.
                h.no_auth();
                assert_auth_failure(h.v().try_cancel_redeem(&a, &id));
                h.advance(1_001);
                h.no_auth();
                assert_eq!(code(h.v().try_cancel_redeem(&b, &id)), 323);
                h.v().cancel_redeem(&a, &id);
                assert_eq!((h.v().shares(&a), h.v().locked(&a)), (600 * UNIT, 0));
            }
        }
        // Nothing of the earmark is left behind.
        let idb = if end == 2 {
            h.cancel(&b, idb);
            h.request(&b, 101 * UNIT)
        } else {
            idb
        };
        if end == 0 {
            assert_eq!(code(h.v().try_execute_redeem(&idb)), 325);
            h.try_unwind(&b, idb, &h.pool).unwrap().unwrap();
        }
        assert_eq!(h.redeem(idb), 101 * UNIT);
    }
}

#[test]
fn a_loss_after_earmarking_never_overpays_and_the_excess_is_released() {
    let (h, _, a, b) = two_members_supplied();
    let ida = h.request(&a, 600 * UNIT);
    h.try_unwind(&a, ida, &h.pool).unwrap().unwrap();
    // What is still supplied loses half: A's claim falls well below the earmark.
    h.move_rate(&h.pool, -5_000);
    let idb = h.request(&b, 400 * UNIT);
    let v = h.val();
    let (claim_a, claim_b) = (v.nav * 6 / 10, v.nav * 4 / 10);
    let held = earmarked(&h, ida);
    assert!(held > buffered(claim_a));
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&idb)), 325);
    // The claim and its buffer stay; only what is above them is freed.
    assert_eq!(h.v().release_excess(&ida), held - buffered(claim_a));
    assert_eq!(earmarked(&h, ida), buffered(claim_a));
    assert_eq!(h.v().release_excess(&ida), 0);
    h.try_unwind(&b, idb, &h.pool).unwrap().unwrap();
    assert_eq!(h.redeem(ida), claim_a);
    assert_eq!(h.redeem(idb), claim_b);
    assert_eq!(h.val().total_shares, 0);
}

#[test]
fn after_a_loss_unwind_is_refused_and_execute_pays_only_the_claim() {
    let (h, _, a, _) = two_members_supplied();
    let id = h.request(&a, 600 * UNIT);
    h.try_unwind(&a, id, &h.pool).unwrap().unwrap();
    h.move_rate(&h.pool, -5_000);
    assert_eq!(code(h.try_unwind(&a, id, &h.pool)), 327);
    // A refused call changes nothing; paying releases the whole earmark.
    assert_eq!(earmarked(&h, id), buffered(600 * UNIT) - 100 * UNIT);
    let (claim, idle) = (h.val().nav * 6 / 10, h.val().idle);
    assert_eq!(h.redeem(id), claim);
    assert_eq!(h.val().idle, idle - claim);
}

#[test]
fn agent_supply_and_base_repay_cannot_spend_earmarked_cash() {
    // Supply: after a loss the earmark can exceed every pending claim, so the earmark itself must hold.
    let (h, root, a, _) = two_members_supplied();
    let id = h.request(&a, 600 * UNIT);
    h.try_unwind(&a, id, &h.pool).unwrap().unwrap();
    h.move_rate(&h.pool, -5_000);
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 100 * UNIT + 1))),
        325
    );
    // Repay: only the earmark is protected, not every pending claim.
    let (h, root) = debt_vault();
    let mut t = h.ticket(root, action::SUPPLY, 600 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    let id = h.request(&h.members[0], 500 * UNIT);
    h.try_unwind(&h.members[0], id, &h.pool2).unwrap().unwrap();
    let free = h.val().idle - earmarked(&h, id);
    assert_eq!(free, 100 * UNIT);
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::REPAY, free + 1))),
        325
    );
    h.exec(&h.ticket(root, action::REPAY, free));
    // Free cash is first come, first served: the request's own earmark is intact, the rest is unwound
    // again.
    assert_eq!(earmarked(&h, id), buffered(500 * UNIT) - 100 * UNIT);
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&id)), 325);
    h.try_unwind(&h.members[0], id, &h.pool2).unwrap().unwrap();
    assert_eq!(h.redeem(id), 500 * UNIT);
}

/// Health floor 1.5 with 500 collateral and 200 owed: collateral may fall to 370.4. An exact unwind of
/// 129.6 passes; with a buffer taken from collateral it would not.
#[test]
fn exit_buffer_never_comes_from_collateral_that_backs_debt() {
    let (h, root) = debt_vault();
    let m = h.members[0].clone();
    let mut t = h.ticket(root, action::SUPPLY, 600 * UNIT);
    t.pool = h.pool2.clone();
    h.exec(&t);
    let shares = 2_296 * UNIT / 10;
    let id = h.request(&m, shares);
    let lack = shares - h.val().idle;
    assert_eq!(h.try_unwind(&m, id, &h.pool).unwrap().unwrap(), lack);
    assert_eq!(h.redeem(id), shares);

    // Plain supply does carry the buffer.
    let id = h.request(&m, 100 * UNIT);
    let lack = buffered(100 * UNIT) - h.val().idle;
    assert_eq!(h.try_unwind(&m, id, &h.pool2).unwrap().unwrap(), lack);
}

#[test]
fn redeem_deadline_is_at_most_thirty_days() {
    let h = H::new();
    let m = h.members[0].clone();
    h.deposit(&m, 10 * UNIT);
    let try_deadline = |deadline: u64| {
        h.auth(
            &m,
            &h.vault,
            "request_redeem",
            (m.clone(), UNIT, 0i128, deadline).into_val(&h.env),
        );
        h.v().try_request_redeem(&m, &UNIT, &0, &deadline)
    };
    assert_eq!(code(try_deadline(NOW + MAX_REDEEM_SECS + 1)), 340);
    assert_eq!(code(try_deadline(u64::MAX)), 340);
    try_deadline(NOW + MAX_REDEEM_SECS).unwrap().unwrap();
}

#[test]
fn repay_debt_checks_caller_pool_debt_amount_and_signature() {
    let (h, _) = debt_vault();
    let m = h.members[0].clone();
    let asset = h.asset.clone();
    let try_repay = |who: &Address, pool: &Address, amount, wallet| {
        code(h.try_repay(who, pool, &asset, amount, wallet))
    };
    assert_eq!(try_repay(&h.outsider, &h.pool, UNIT, true), 302);
    assert_eq!(try_repay(&m, &h.outsider, UNIT, true), 328);
    assert_eq!(try_repay(&m, &h.pool2, UNIT, true), 328);
    assert_eq!(try_repay(&m, &h.pool, 0, false), 311);
    assert_eq!(try_repay(&m, &h.pool, -1, false), 311);
    assert_eq!(
        code(h.try_repay(&m, &h.pool, &h.other_asset, UNIT, true)),
        326
    );
    assert_eq!(try_repay(&m, &h.pool, 801 * UNIT, false), 325);
    h.auth(
        &h.outsider,
        &h.vault,
        "repay_debt",
        (m.clone(), h.pool.clone(), asset.clone(), UNIT, false).into_val(&h.env),
    );
    assert_auth_failure(h.v().try_repay_debt(&m, &h.pool, &asset, &UNIT, &false));
    // A signature for the call alone does not let the vault pull the wallet.
    h.auth(
        &m,
        &h.vault,
        "repay_debt",
        (m.clone(), h.pool.clone(), asset.clone(), UNIT, true).into_val(&h.env),
    );
    assert_auth_failure(h.v().try_repay_debt(&m, &h.pool, &asset, &UNIT, &true));

    // Works with the agent revoked, paused and expired; a wallet surplus comes straight back.
    h.revoke(&m);
    h.pause(&m);
    h.advance(2_000_000);
    let (bal, idle) = (h.balance(&m), h.val().idle);
    assert_eq!(
        h.try_repay(&m, &h.pool, &asset, 300 * UNIT, true)
            .unwrap()
            .unwrap(),
        200 * UNIT
    );
    assert_eq!(h.balance(&m), bal - 200 * UNIT);
    assert_eq!((h.val().idle, h.val().debt), (idle, 0));
    assert_eq!(h.balance(&h.vault), idle);
    assert_eq!(h.token().allowance(&h.vault, &h.pool), 0);
    assert_eq!(try_repay(&m, &h.pool, UNIT, false), 326);
}

#[test]
fn debt_rule_needs_exactly_the_one_founder() {
    // One founder, more members in a later version: no debt rule.
    let h = H::with(Opts {
        members: 1,
        ..Opts::default()
    });
    let mut p = h.params(2);
    let mut members = std::vec![h.members[0].clone(), h.outsider.clone()];
    members.sort();
    p.members = vec![&h.env, members[0].clone(), members[1].clone()];
    p.debt.0 = Some(sync_common::DebtRule {
        asset: h.asset.clone(),
        max_debt: UNIT,
        min_health_bps: 15_000,
    });
    assert_eq!(propose_code(&h, &p), 105);
    // One member who is not the founder.
    p.members = vec![&h.env, h.outsider.clone()];
    assert_eq!(propose_code(&h, &p), 105);
}

#[test]
fn execute_rechecks_the_vaults_own_mandate_hash_and_expiry() {
    for case in 0..2 {
        let h = H::new();
        h.deposit(&h.members[0], 100 * UNIT);
        let other = Address::generate(&h.env);
        let mut founders = Vec::new(&h.env);
        for m in &h.members {
            founders.push_back(m.clone());
        }
        h.env.register_at(
            &other,
            Mandate,
            (
                h.group_id.clone(),
                h.vault.clone(),
                h.authority.clone(),
                h.asset.clone(),
                founders,
            ),
        );
        h.env
            .register_at(&h.authority, Authority, (other.clone(), h.vault.clone()));
        let c = MandateClient::new(&h.env, &other);
        let mut p = h.params(1);
        if case == 0 {
            p.max_action -= 1; // another hash
        } else {
            p.expires_at += 1_000; // the authority's mandate outlives the vault's
            p.agent_expires_at = p.expires_at;
        }
        h.auth(
            &h.members[0],
            &other,
            "propose",
            (h.members[0].clone(), p.clone()).into_val(&h.env),
        );
        let hash = c.propose(&h.members[0], &p);
        for m in &h.members {
            h.auth(
                m,
                &other,
                "approve",
                (m.clone(), hash.clone()).into_val(&h.env),
            );
            c.approve(m, &hash);
        }
        h.no_auth();
        c.activate(&hash);
        let root = h.open_root();
        if case == 1 {
            h.advance(1_000_500);
        }
        let mut t = h.ticket(root, action::SUPPLY, 50 * UNIT);
        t.mandate_hash = hash;
        t.deadline = h.env.ledger().timestamp() + 10;
        assert_eq!(code(h.try_exec(&t)), if case == 0 { 306 } else { 305 });
    }
}

#[test]
fn every_deposit_mints_at_least_min_mint() {
    let h = H::new();
    let m = h.members[0].clone();
    h.deposit(&m, UNIT);
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&m, MIN_MINT - 1, 0, &h.key(), &h.hash(), &q)),
        312
    );
    assert_eq!(h.deposit(&m, MIN_MINT), MIN_MINT);
    let mut i = h.intent(&m, &h.outsider, UNIT);
    i.min_shares = MIN_MINT - 1;
    h.auth(
        &m,
        &h.vault,
        "register_intent",
        (i.clone(),).into_val(&h.env),
    );
    assert_eq!(code(h.v().try_register_intent(&i)), 311);
}

#[test]
#[should_panic(expected = "Error(Contract, #311)")]
fn constructor_refuses_a_first_deposit_minimum_below_min_mint() {
    let h = H::new();
    let at = Address::generate(&h.env);
    h.env.register_at(
        &at,
        GroupVault,
        (
            h.mandate.clone(),
            h.authority.clone(),
            h.asset.clone(),
            QUOTE_AGE,
            MIN_MINT - 1,
        ),
    );
    GroupVaultClient::new(&h.env, &at).config();
}

#[test]
fn quote_debt_may_differ_by_ten_bps_and_one_atom() {
    let (h, _) = debt_vault();
    let m = h.members[0].clone();
    let tolerance = 200 * UNIT / 1_000 + 1;
    for (delta, ok) in [
        (tolerance, true),
        (-tolerance, true),
        (tolerance + 1, false),
        (-tolerance - 1, false),
    ] {
        let mut q = h.quote();
        q.liabilities += delta;
        q.total_shares = -7; // not compared
        let r = h.try_deposit(&m, UNIT, 0, &h.key(), &h.hash(), &q);
        if ok {
            r.unwrap().unwrap();
        } else {
            assert_eq!(code(r), 310);
        }
    }
    let mut q = h.quote();
    q.liabilities = i128::MIN;
    assert_eq!(
        code(h.try_deposit(&m, UNIT, 0, &h.key(), &h.hash(), &q)),
        316
    );
}

#[test]
fn revoke_needs_a_holder_ancestor_or_member() {
    let h = H::new();
    let root = h.open_root();
    let sub = h.outsider.clone();
    let pools = vec![&h.env, h.pool.clone()];
    let exp = h.env.ledger().timestamp() + 1_000;
    let child = h
        .try_child(
            &h.agent,
            root,
            &sub,
            action::SUPPLY,
            &pools,
            UNIT,
            UNIT,
            exp,
        )
        .unwrap()
        .unwrap();
    let try_revoke = |who: &Address, id| {
        h.auth(
            who,
            &h.authority,
            "revoke",
            (who.clone(), id).into_val(&h.env),
        );
        h.a().try_revoke(who, &id)
    };
    assert_eq!(code(try_revoke(&sub, root)), 212);
    let stranger = Address::generate(&h.env);
    assert_eq!(code(try_revoke(&stranger, child)), 212);
    h.auth(
        &stranger,
        &h.authority,
        "revoke",
        (sub.clone(), child).into_val(&h.env),
    );
    assert_auth_failure(h.a().try_revoke(&sub, &child));
    try_revoke(&h.agent, child).unwrap().unwrap(); // ancestor holder
    assert_eq!(code(try_revoke(&h.agent, child)), 213);
    try_revoke(&h.members[1], root).unwrap().unwrap(); // active member
    h.close(&sub, child);
    assert_eq!(code(try_revoke(&sub, child)), 213);
}

/// Every order of revoking and closing a child and a grandchild: budget is conserved and each lease is
/// settled exactly once.
#[test]
fn revoke_and_close_in_every_order_release_the_budget_once() {
    fn orders(
        left: &mut std::vec::Vec<u8>,
        done: &mut std::vec::Vec<u8>,
        out: &mut std::vec::Vec<std::vec::Vec<u8>>,
    ) {
        if left.is_empty() {
            out.push(done.clone());
        }
        for i in 0..left.len() {
            let op = left.remove(i);
            done.push(op);
            orders(left, done, out);
            done.pop();
            left.insert(i, op);
        }
    }
    let mut all = std::vec::Vec::new();
    // 0 revoke child, 1 revoke grandchild, 2 close child, 3 close grandchild, each twice for closes.
    orders(
        &mut std::vec![0, 1, 2, 3, 2, 3],
        &mut std::vec::Vec::new(),
        &mut all,
    );
    all.sort();
    all.dedup();
    for order in all {
        let h = H::new();
        h.deposit(&h.members[0], 1_000 * UNIT);
        let root = h.open_root();
        let sub = h.outsider.clone();
        let pools = vec![&h.env, h.pool.clone()];
        let exp = h.env.ledger().timestamp() + 1_000;
        let c = h
            .try_child(
                &h.agent,
                root,
                &sub,
                action::SUPPLY,
                &pools,
                90 * UNIT,
                90 * UNIT,
                exp,
            )
            .unwrap()
            .unwrap();
        let g = h
            .try_child(
                &sub,
                c,
                &sub,
                action::SUPPLY,
                &pools,
                40 * UNIT,
                40 * UNIT,
                exp,
            )
            .unwrap()
            .unwrap();
        for (lease, amount) in [(c, 7 * UNIT), (g, 5 * UNIT)] {
            let mut t = h.ticket(lease, action::SUPPLY, amount);
            t.agent = sub.clone();
            h.exec(&t);
        }
        let (mut c_closed, mut g_closed) = (false, false);
        let (mut c_dead, mut g_dead) = (false, false);
        for op in order.iter().copied().chain([3, 2]) {
            let lease = if op % 2 == 0 { c } else { g };
            let member = h.members[0].clone();
            if op < 2 {
                h.auth(
                    &member,
                    &h.authority,
                    "revoke",
                    (member.clone(), lease).into_val(&h.env),
                );
                let r = h.a().try_revoke(&member, &lease);
                let dead = if lease == c { &mut c_dead } else { &mut g_dead };
                if *dead {
                    assert_eq!(code(r), 213, "{order:?}");
                } else {
                    r.unwrap().unwrap();
                    *dead = true;
                }
            } else {
                h.auth(
                    &member,
                    &h.authority,
                    "close",
                    (member.clone(), lease).into_val(&h.env),
                );
                let r = h.a().try_close(&member, &lease);
                if lease == g {
                    if g_closed {
                        assert_eq!(code(r), 213, "{order:?}");
                    } else {
                        r.unwrap().unwrap();
                        (g_closed, g_dead) = (true, true);
                    }
                } else if c_closed {
                    assert_eq!(code(r), 213, "{order:?}");
                } else if !g_closed {
                    assert_eq!(code(r), 214, "{order:?}");
                } else {
                    r.unwrap().unwrap();
                    (c_closed, c_dead) = (true, true);
                }
            }
            let held = h.a().lease(&root).unwrap();
            let child = h.a().lease(&c).unwrap();
            let want = if c_closed {
                (0, 12 * UNIT)
            } else {
                (90 * UNIT, 0)
            };
            assert_eq!((held.reserved, held.spent), want, "{order:?}");
            let want = if g_closed {
                (0, 12 * UNIT)
            } else {
                (40 * UNIT, 7 * UNIT)
            };
            assert_eq!((child.reserved, child.spent), want, "{order:?}");
        }
        assert!(c_closed && g_closed);
    }
}

// ---- M2: share price attacks ----

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

/// The attacker deposits `amount` if the vault will take it.
fn attack_deposit(h: &H, amount: i128) {
    let att = h.members[0].clone();
    if amount > 0 && amount <= h.balance(&att) {
        let q = h.quote();
        let _ = h.try_deposit(&att, amount, 0, &h.key(), &h.hash(), &q);
    }
}

fn attack_redeem(h: &H, shares: i128) {
    let att = h.members[0].clone();
    let shares = shares.min(h.v().shares(&att));
    if shares > 0 {
        let id = h.request(&att, shares);
        for p in [h.pool.clone(), h.pool2.clone()] {
            let _ = h.try_unwind(&att, id, &p);
        }
        h.no_auth();
        if h.v().try_execute_redeem(&id).is_err() {
            h.cancel(&att, id);
        }
    }
}

/// The victim deposits `amount` with no price protection; returns what they lost at once, if accepted.
fn victim(h: &H, amount: i128) -> Option<i128> {
    let vic = h.members[1].clone();
    let q = h.quote();
    let shares = h
        .try_deposit(&vic, amount, 0, &h.key(), &h.hash(), &q)
        .ok()?
        .ok()?;
    assert!(shares >= MIN_MINT);
    let v = h.val();
    Some(amount - shares * v.nav / v.total_shares)
}

/// Searches attacker strategies for the worst loss of a later depositor. Loss must stay within 1 bp of
/// the deposit plus one atom of flooring. A `min_shares` of zero is used, the weakest victim.
#[test]
fn p04_no_attacker_strategy_costs_a_later_depositor_more_than_one_bp() {
    let mut rng = Rng(0x5EED_2026_1223_0002);
    let (mut tried, mut accepted, mut worst_bps_e4, mut top_price) = (0u32, 0u32, 0i128, 0i128);
    for trial in 0..120u64 {
        let h = H::with(Opts {
            min_liquid_bps: 0,
            max_exposure_bps: 10_000,
            max_action: i128::MAX / 4,
            max_period_spend: i128::MAX / 4,
            agent_budget: i128::MAX / 4,
            ..Opts::default()
        });
        h.deposit(&h.members[0], UNIT);
        let root = h.open_root();
        // Half the trials start from a price already pushed up by up to 2^11 of yield.
        if trial % 2 == 0 {
            h.exec(&h.ticket(root, action::SUPPLY, UNIT));
            for _ in 0..trial % 12 {
                h.move_rate(&h.pool, 10_000);
            }
        }
        // The number of shares the attacker likes to leave outstanding.
        let keep = [1, 2, 3, 7, 100, MIN_MINT, MIN_MINT + 1][(trial % 7) as usize];
        for _ in 0..40 {
            let v = h.val();
            let (s, nav) = (v.total_shares, v.nav);
            // The smallest deposit that mints `n` shares, and the largest that still mints only `n`.
            let least = |n: i128| (n * nav + s - 1) / s;
            let most = |n: i128| ((n + 1) * nav - 1) / s;
            match rng.below(10) {
                0 => attack_redeem(&h, h.v().shares(&h.members[0]) - keep),
                1 => attack_redeem(&h, 1 + rng.below(3) as i128),
                2 => attack_redeem(&h, h.v().shares(&h.members[0]) / 2),
                3 if s > 0 => attack_deposit(&h, most(MIN_MINT)),
                4 if s > 0 => attack_deposit(&h, least(MIN_MINT)),
                5 if s > 0 => attack_deposit(&h, most(MIN_MINT + rng.below(50_000) as i128)),
                6 if s > 0 => attack_deposit(&h, 2 * nav / s - 1), // the reviewer's ratchet
                7 => {
                    // Yield the attacker waits for.
                    if v.idle > 0 {
                        let _ = h.try_exec(&h.ticket(root, action::SUPPLY, v.idle));
                    }
                    let p = FixturePoolClient::new(&h.env, &h.pool);
                    if p.get_reserve(&h.asset).data.b_rate < 1_000 * 1_000_000_000_000 {
                        h.move_rate(&h.pool, 1 + rng.below(5_000) as i128);
                    }
                }
                8 => h.donate(&h.outsider, &h.vault, 1 + rng.below(UNIT as u64) as i128),
                _ => attack_deposit(&h, MIN_MINT + rng.below(UNIT as u64) as i128),
            }
        }
        // Victim amounts around every rounding edge of the price the attacker left behind.
        let v = h.val();
        if v.total_shares == 0 || v.nav == 0 {
            continue;
        }
        top_price = top_price.max(v.nav / v.total_shares);
        let edge = |n: i128| ((n + 1) * v.nav - 1) / v.total_shares;
        for amount in [
            edge(MIN_MINT - 1),
            edge(MIN_MINT),
            edge(MIN_MINT + 1),
            edge(3 * MIN_MINT),
            207 * UNIT,
        ] {
            if amount <= 0 || amount > h.balance(&h.members[1]) {
                continue;
            }
            tried += 1;
            if let Some(loss) = victim(&h, amount) {
                accepted += 1;
                assert!(
                    loss <= amount / 10_000 + 1,
                    "trial {trial}: {amount} lost {loss}"
                );
                worst_bps_e4 = worst_bps_e4.max(loss.max(0) * 100_000_000 / amount);
            }
        }
    }
    assert!(accepted > 300, "{accepted} of {tried}");
    println!(
        "{accepted} of {tried} victim deposits accepted; worst loss {worst_bps_e4}e-4 bp; highest price {top_price} atoms per share"
    );
}

// ---- borrowing and membership history ----

fn one_member() -> Opts {
    Opts {
        members: 1,
        ..Opts::default()
    }
}

/// Version `v` with the founder, a second member and no debt rule.
fn joined(h: &H, v: u32) -> (MandateParams, Address) {
    let joiner = Address::generate(&h.env);
    let mut members = std::vec![h.members[0].clone(), joiner.clone()];
    members.sort();
    let mut p = h.params(v);
    p.members = vec![&h.env, members[0].clone(), members[1].clone()];
    p.debt.0 = None;
    (p, joiner)
}

fn with_debt(h: &H, v: u32) -> MandateParams {
    let mut p = h.params(v);
    p.debt.0 = Some(sync_common::DebtRule {
        asset: h.asset.clone(),
        max_debt: 500 * UNIT,
        min_health_bps: 15_000,
    });
    p
}

#[test]
fn shared_money_never_joins_outstanding_debt() {
    let (h, _) = debt_vault();
    let (p, joiner) = joined(&h, 2);
    assert_eq!(propose_code(&h, &p), 105);
    // Also not after the debt is repaid, nor through an intermediate debt-free version.
    h.try_repay(&h.members[0], &h.pool, &h.asset, 200 * UNIT, false)
        .unwrap()
        .unwrap();
    let mut solo = h.params(2);
    solo.debt.0 = None;
    h.activate(&solo);
    assert_eq!(propose_code(&h, &joined(&h, 3).0), 105);
    // Someone replacing the founder is refused too.
    let mut other = h.params(3);
    other.members = vec![&h.env, joiner.clone()];
    other.debt.0 = None;
    assert_eq!(propose_code(&h, &other), 105);
    // And a non-member cannot deposit their way in.
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &h.asset).mint(&joiner, &(100 * UNIT));
    h.no_auth();
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&joiner, 100 * UNIT, 0, &h.key(), &h.hash(), &q)),
        302
    );
}

/// A proposal with more members, fully approved before the debt version became active, is gone: there is
/// only ever one open proposal and it cannot come back.
#[test]
fn a_proposal_opened_before_borrowing_cannot_add_members_afterwards() {
    let h = H::with(one_member());
    let (p, joiner) = joined(&h, 2);
    let early = h.propose(&h.members[0], &p);
    h.approve(&h.members[0], &early);
    h.approve(&joiner, &early);
    h.activate(&with_debt(&h, 3));
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&early)), 106);
    assert_eq!(propose_code(&h, &joined(&h, 4).0), 105);
}

#[test]
fn a_group_that_was_ever_shared_cannot_borrow() {
    let h = H::with(one_member());
    let (p, joiner) = joined(&h, 2);
    h.activate(&p);
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &h.asset).mint(&joiner, &(100 * UNIT));
    h.no_auth();
    h.deposit(&joiner, 100 * UNIT);
    // The joiner keeps shares after being removed, so debt would sit under their money.
    let mut alone = h.params(3);
    alone.debt.0 = None;
    let hash = h.propose(&h.members[0], &alone);
    h.approve(&h.members[0], &hash);
    h.approve(&joiner, &hash);
    h.no_auth();
    h.m().activate(&hash);
    assert_eq!(propose_code(&h, &with_debt(&h, 4)), 105);
}

// ---- stopping while a proposal is open ----

#[test]
fn a_removed_member_with_shares_still_discards_the_proposal_by_stopping() {
    let h = H::new();
    let leaver = h.members[2].clone();
    h.deposit(&leaver, 100 * UNIT);
    for (version, revoke) in [(2, false), (3, true)] {
        let mut p = h.params(version);
        p.members.pop_back();
        let hash = h.propose(&h.members[0], &p);
        for m in &h.members {
            h.approve(m, &hash);
        }
        if revoke {
            h.revoke(&leaver);
        } else {
            h.pause(&leaver);
        }
        h.no_auth();
        assert!(h.m().try_activate(&hash).is_err());
    }
}

#[test]
fn a_member_without_shares_cannot_veto_their_removal() {
    for revoke in [false, true] {
        let h = H::new();
        let leaver = h.members[2].clone();
        let mut p = h.params(2);
        p.members.pop_back();
        let hash = h.propose(&h.members[0], &p);
        h.approve(&h.members[0], &hash);
        h.approve(&h.members[1], &hash);
        if revoke {
            h.revoke(&leaver);
        } else {
            h.pause(&leaver);
        }
        h.no_auth();
        h.m().activate(&hash);
        assert_eq!(h.m().active().unwrap().params.members, p.members);
    }
}
