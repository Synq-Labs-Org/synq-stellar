//! Share accounting. Pool positions use the hand-written `FixturePool`, so these are unit evidence.

use soroban_sdk::{testutils::Ledger, BytesN, IntoVal};
use sync_common::{action, NavQuote};
use sync_tests::*;

/// Puts `amount` of idle cash to work and returns the lease used.
fn supply(h: &H, amount: i128) -> u64 {
    let lease = h.open_root();
    h.exec(&h.ticket(lease, action::SUPPLY, amount));
    lease
}

#[test]
fn p04_t01_unequal_deposits_get_one_to_two_shares() {
    let h = H::new();
    let a = h.deposit(&h.members[0], 100 * UNIT);
    let b = h.deposit(&h.members[1], 200 * UNIT);
    assert_eq!((a, b), (100 * UNIT, 200 * UNIT));
    assert_eq!(h.v().shares(&h.members[1]), 2 * h.v().shares(&h.members[0]));
    assert_eq!(h.val().nav, 300 * UNIT);
}

#[test]
fn p04_t02_late_join_does_not_dilute() {
    let h = H::new();
    h.deposit(&h.members[0], 100 * UNIT);
    h.deposit(&h.members[1], 200 * UNIT);
    supply(&h, 270 * UNIT);
    // +1/9 on the 270 supplied takes NAV from 300 to 330.
    let c = FixturePoolClient::new(&h.env, &h.pool);
    c.set_rates(&h.asset, &1_111_111_111_112, &1_000_000_000_000);
    assert_eq!(h.val().nav, 330 * UNIT);
    let minted = h.deposit(&h.members[2], 110 * UNIT);
    assert_eq!(minted, 100 * UNIT);
    let v = h.val();
    assert_eq!((v.nav, v.total_shares), (440 * UNIT, 400 * UNIT));
}

#[test]
fn p04_t03_loss_is_shared_pro_rata() {
    let h = H::new();
    h.deposit(&h.members[0], 100 * UNIT);
    h.deposit(&h.members[1], 200 * UNIT);
    supply(&h, 270 * UNIT);
    // -1/9 on 270 supplied: NAV 270.
    h.p()
        .set_rates(&h.asset, &888_888_888_889, &1_000_000_000_000);
    assert_eq!(h.val().nav, 270 * UNIT);
    let v = h.val();
    for (i, want) in [(0, 90 * UNIT), (1, 180 * UNIT)] {
        let claim = h.v().shares(&h.members[i]) * v.nav / v.total_shares;
        assert_eq!(claim, want);
    }
    // No guarantee: a request asking for the principal back is not paid and stays pending.
    let id = h
        .try_request(&h.members[0], 100 * UNIT, 100 * UNIT)
        .unwrap()
        .unwrap();
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&id)), 324);
    assert_eq!(h.v().locked(&h.members[0]), 100 * UNIT);
}

#[test]
fn p04_t04_rounding_never_overpays_over_thousands_of_amounts() {
    let h = H::new();
    let mut x: u64 = 0x1234_5678_9abc_def1;
    let mut next = move || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    h.deposit(&h.members[0], 100 * UNIT);
    // Non-terminating share price.
    supply(&h, 90 * UNIT);
    h.p()
        .set_rates(&h.asset, &1_333_333_333_333, &1_000_000_000_000);
    h.env.mock_all_auths();
    soroban_sdk::token::StellarAssetClient::new(&h.env, &h.asset).mint(&h.pool, &(100 * UNIT));
    h.no_auth();
    for _ in 0..1_000 {
        let m = h.members[1 + (next() % 2) as usize].clone();
        let amount = 2 * MIN_MINT + (next() % (5 * UNIT as u64)) as i128;
        let v = h.val();
        let shares = h.deposit(&m, amount);
        // Immediate redemption of what was just minted never returns more than was paid in.
        let id = h.request(&m, shares);
        let payout = h.redeem(id);
        assert!(
            payout <= amount && payout >= amount - 3,
            "{payout} {amount}"
        );
        let after = h.val();
        assert!(after.nav >= v.nav);
        assert!(h.balance(&h.vault) >= 0 && after.idle >= 0);
        assert_eq!(after.total_shares, v.total_shares);
    }
}

#[test]
fn p04_t05_same_deposit_key_credits_once() {
    let h = H::new();
    let m = h.members[0].clone();
    let key = h.key();
    let q = h.quote();
    h.try_deposit(&m, 10 * UNIT, 0, &key, &h.hash(), &q)
        .unwrap()
        .unwrap();
    let bal = h.balance(&m);
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&m, 10 * UNIT, 0, &key, &h.hash(), &q)),
        307
    );
    assert_eq!(h.v().shares(&m), 10 * UNIT);
    assert_eq!(h.balance(&m), bal);
}

#[test]
fn p04_t06_rights_no_sweep_own_exit_only_nonmember_denied() {
    let h = H::new();
    let m = h.members[1].clone();
    h.deposit(&m, 50 * UNIT);
    // Neither the first founder nor the agent can move the vault's funds.
    for who in [&h.members[0], &h.agent] {
        h.auth(
            who,
            &h.asset,
            "transfer",
            (h.vault.clone(), who.clone(), UNIT).into_val(&h.env),
        );
        assert_auth_failure(h.token().try_transfer(&h.vault, who, &UNIT));
    }
    // The first founder cannot request or spend another member's shares.
    assert_eq!(code(h.try_request(&h.members[0], UNIT, 0)), 321);
    let deadline = h.env.ledger().timestamp() + 100;
    h.auth(
        &h.members[0],
        &h.vault,
        "request_redeem",
        (m.clone(), UNIT, 0i128, deadline).into_val(&h.env),
    );
    assert_auth_failure(h.v().try_request_redeem(&m, &UNIT, &0, &deadline));
    // Non-member denied.
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&h.outsider, 10 * UNIT, 0, &h.key(), &h.hash(), &q)),
        302
    );
    // The member exits without anyone else.
    let id = h.request(&m, 50 * UNIT);
    let before = h.balance(&m);
    h.redeem(id);
    assert_eq!(h.balance(&m), before + 50 * UNIT);
    assert_eq!(h.v().shares(&m), 0);
}

#[test]
fn p04_t07_stale_quote_or_liability_mismatch_is_rejected() {
    let h = H::new();
    let m = h.members[0].clone();
    h.deposit(&m, 10 * UNIT);
    let good = h.quote();
    let try_q = |q: &NavQuote| code(h.try_deposit(&m, UNIT, 0, &h.key(), &h.hash(), q));
    // With no debt the tolerance is the single rounding atom.
    let mut q = good.clone();
    q.liabilities = 2;
    assert_eq!(try_q(&q), 310);
    let mut q = good.clone();
    q.ledger += 1;
    assert_eq!(try_q(&q), 309);
    h.env
        .ledger()
        .with_mut(|l| l.sequence_number += QUOTE_AGE + 1);
    assert_eq!(try_q(&good), 309);
    assert_eq!(h.v().shares(&m), 10 * UNIT);
    let fresh = h.quote();
    h.try_deposit(&m, UNIT, 0, &h.key(), &h.hash(), &fresh)
        .unwrap()
        .unwrap();
}

#[test]
fn p04_t07_deadline_hash_min_shares_and_first_deposit_minimum() {
    let h = H::new();
    let m = h.members[0].clone();
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&m, MIN_FIRST - 1, 0, &h.key(), &h.hash(), &q)),
        311
    );
    assert_eq!(
        code(h.try_deposit(&m, UNIT, UNIT + 1, &h.key(), &h.hash(), &q)),
        312
    );
    let wrong = BytesN::from_array(&h.env, &[1; 32]);
    assert_eq!(code(h.try_deposit(&m, UNIT, 0, &h.key(), &wrong, &q)), 306);
    let key = h.key();
    h.auth_paying(
        &m,
        &h.vault,
        "deposit",
        (
            m.clone(),
            UNIT,
            0i128,
            key.clone(),
            h.hash(),
            NOW - 1,
            q.clone(),
        )
            .into_val(&h.env),
        &h.vault,
        UNIT,
    );
    assert_eq!(
        code(
            h.v()
                .try_deposit(&m, &UNIT, &0, &key, &h.hash(), &(NOW - 1), &q)
        ),
        308
    );
}

#[test]
fn p04_t07_total_loss_blocks_new_capital() {
    let h = H::with(Opts {
        min_liquid_bps: 0,
        max_exposure_bps: 10_000,
        ..Opts::default()
    });
    h.deposit(&h.members[0], 100 * UNIT);
    supply(&h, 100 * UNIT);
    h.p().set_rates(&h.asset, &0, &1_000_000_000_000);
    assert_eq!(h.val().nav, 0);
    let q = h.quote();
    assert_eq!(
        code(h.try_deposit(&h.members[1], UNIT, 0, &h.key(), &h.hash(), &q)),
        313
    );
    let id = h.request(&h.members[0], 100 * UNIT);
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&id)), 326);
}
