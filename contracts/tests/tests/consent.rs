//! Mandate consent. Real Mandate and GroupVault contracts and the real Stellar Asset Contract in the
//! host; authorization entries are explicit.

use soroban_sdk::{BytesN, IntoVal};
use sync_common::DebtRule;
use sync_tests::*;

fn inactive() -> H {
    H::with(Opts {
        activate: false,
        ..Opts::default()
    })
}

#[test]
fn p03_t05_consent_threshold_one_signature_missing_keeps_mandate_inactive() {
    let h = inactive();
    let p = h.params(1);
    let hash = h.propose(&h.members[0], &p);
    h.approve(&h.members[0], &hash);
    h.approve(&h.members[1], &hash);
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&hash)), 111);
    assert!(h.m().active().is_none());
    // Nothing that needs a mandate works.
    let quote = h.quote();
    assert_eq!(
        code(h.try_deposit(&h.members[0], 10 * UNIT, 0, &h.key(), &hash, &quote)),
        303
    );
    h.approve(&h.members[2], &hash);
    h.no_auth();
    h.m().activate(&hash);
    assert_eq!(h.m().active().unwrap().hash, hash);
    assert_eq!(h.m().active().unwrap().epoch, 1);
}

#[test]
fn p03_t05_approval_needs_the_members_own_signature() {
    let h = inactive();
    let hash = h.propose(&h.members[0], &h.params(1));
    // The agent signs for member 1: rejected.
    h.auth(
        &h.agent,
        &h.mandate,
        "approve",
        (h.members[1].clone(), hash.clone()).into_val(&h.env),
    );
    assert_auth_failure(h.m().try_approve(&h.members[1], &hash));
    // Member 1 signs approval of a different hash: rejected.
    let other = BytesN::from_array(&h.env, &[3; 32]);
    h.auth(
        &h.members[1],
        &h.mandate,
        "approve",
        (h.members[1].clone(), other).into_val(&h.env),
    );
    assert_auth_failure(h.m().try_approve(&h.members[1], &hash));
    assert!(!h.m().approved(&hash, &h.members[1]));
}

#[test]
fn p03_t06_revision_invalidates_previous_approvals_and_rejects_replay() {
    let h = inactive();
    let p1 = h.params(1);
    let h1 = h.propose(&h.members[0], &p1);
    for m in &h.members {
        h.approve(m, &h1);
    }
    // A changed policy replaces the open proposal; the fully approved v1 can no longer activate.
    let mut p2 = h.params(2);
    p2.max_action += 1;
    // Version 2 must keep the founders-only rule only for version 1.
    let h2 = h.propose(&h.members[1], &p2);
    assert_ne!(h1, h2);
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&h1)), 107);
    assert_eq!(code(h.m().try_activate(&h2)), 111);
    for m in &h.members {
        assert!(!h.m().approved(&h2, m));
    }
    for m in &h.members {
        h.approve(m, &h2);
    }
    h.no_auth();
    h.m().activate(&h2);
    // Replays.
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&h2)), 106);
    h.auth(
        &h.members[0],
        &h.mandate,
        "propose",
        (h.members[0].clone(), p2.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_propose(&h.members[0], &p2)), 103);
    let p3 = h.params(3);
    let h3 = h.propose(&h.members[0], &p3);
    h.auth(
        &h.members[0],
        &h.mandate,
        "approve",
        (h.members[0].clone(), h2.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_approve(&h.members[0], &h2)), 107);
    h.approve(&h.members[0], &h3);
    h.auth(
        &h.members[0],
        &h.mandate,
        "approve",
        (h.members[0].clone(), h3.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_approve(&h.members[0], &h3)), 110);
}

#[test]
fn p03_t06_reproposing_identical_terms_clears_approvals_of_the_earlier_proposal() {
    let h = inactive();
    let hash = h.propose(&h.members[0], &h.params(1));
    h.approve(&h.members[0], &hash);
    // Version 1 again is not the next version.
    h.auth(
        &h.members[0],
        &h.mandate,
        "propose",
        (h.members[0].clone(), h.params(1)).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_propose(&h.members[0], &h.params(1))), 103);
}

#[test]
fn p03_t06_deadline_and_bounds() {
    let h = inactive();
    let good = h.params(1);
    let reject = |p: sync_common::MandateParams, expected: u32| {
        h.auth(
            &h.members[0],
            &h.mandate,
            "propose",
            (h.members[0].clone(), p.clone()).into_val(&h.env),
        );
        assert_eq!(code(h.m().try_propose(&h.members[0], &p)), expected);
    };
    let mut p = good.clone();
    p.network_id = BytesN::from_array(&h.env, &[1; 32]);
    reject(p, 104);
    let mut p = good.clone();
    p.vault = h.outsider.clone();
    reject(p, 104);
    let mut p = good.clone();
    p.agent = h.members[2].clone();
    reject(p, 105);
    let mut p = good.clone();
    p.min_liquid_bps = 10_001;
    reject(p, 105);
    for zero in 0..4 {
        let mut p = good.clone();
        match zero {
            0 => p.max_action = 0,
            1 => p.max_period_spend = 0,
            2 => p.agent_budget = 0,
            _ => p.period_secs = 0,
        }
        reject(p, 105);
    }
    // A sole founder, so the health bounds are what refuses these.
    let solo = H::with(Opts {
        members: 1,
        activate: false,
        ..Opts::default()
    });
    for health in [9_999u32, 1_000_001] {
        let mut p = solo.params(1);
        p.debt.0 = Some(DebtRule {
            asset: solo.asset.clone(),
            max_debt: 1,
            min_health_bps: health,
        });
        solo.auth(
            &solo.members[0],
            &solo.mandate,
            "propose",
            (solo.members[0].clone(), p.clone()).into_val(&solo.env),
        );
        assert_eq!(code(solo.m().try_propose(&solo.members[0], &p)), 105);
    }
    let mut p = good.clone();
    p.approval_deadline = NOW;
    reject(p, 105);
    // Unsorted or duplicated members and pools break canonical encoding.
    let mut p = good.clone();
    let first = p.members.pop_front_unchecked();
    p.members.push_back(first);
    reject(p, 105);
    let mut p = good.clone();
    let r = p.pools.get_unchecked(0);
    p.pools.set(1, r);
    reject(p, 105);
    // A version 1 member set other than the founders.
    let mut p = good.clone();
    p.members.pop_back();
    reject(p, 105);

    let hash = h.propose(&h.members[0], &good);
    h.advance(10_000);
    h.auth(
        &h.members[0],
        &h.mandate,
        "approve",
        (h.members[0].clone(), hash.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_approve(&h.members[0], &hash)), 108);
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&hash)), 108);
}

#[test]
fn p03_t06_min_health_upper_bound_is_accepted() {
    let h = H::with(Opts {
        members: 1,
        activate: false,
        ..Opts::default()
    });
    let mut p = h.params(1);
    p.debt.0 = Some(DebtRule {
        asset: h.asset.clone(),
        max_debt: 1,
        min_health_bps: 1_000_000,
    });
    h.activate(&p);
}

#[test]
fn p03_t05_removed_member_with_shares_must_approve_their_removal() {
    let h = H::new();
    let leaver = h.members[2].clone();
    h.deposit(&leaver, 10 * UNIT);
    let mut p = h.params(2);
    p.members.pop_back();
    let hash = h.propose(&h.members[0], &p);
    h.approve(&h.members[0], &hash);
    h.approve(&h.members[1], &hash);
    h.no_auth();
    assert_eq!(code(h.m().try_activate(&hash)), 111);
    h.approve(&leaver, &hash);
    h.no_auth();
    h.m().activate(&hash);
    // Removed, but their shares and exit right remain.
    let id = h.request(&leaver, 10 * UNIT);
    assert_eq!(h.redeem(id), 10 * UNIT);
}

#[test]
fn p03_t05_a_founder_cannot_drop_the_others_before_the_first_activation() {
    let h = inactive();
    h.propose(&h.members[0], &h.params(1));
    let mut p = h.params(2);
    p.members = soroban_sdk::vec![&h.env, h.members[0].clone()];
    h.auth(
        &h.members[0],
        &h.mandate,
        "propose",
        (h.members[0].clone(), p.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_propose(&h.members[0], &p)), 105);
}
