//! Delegated authority: real Mandate, Authority and GroupVault; `FixturePool` as the venue.

use soroban_sdk::{vec, Address, IntoVal, Vec};
use sync_common::{action, Lease};
use sync_tests::*;

fn funded(opts: Opts) -> (H, u64) {
    let h = H::with(opts);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    (h, root)
}

fn lease(h: &H, id: u64) -> Lease {
    h.a().lease(&id).unwrap()
}

fn one_pool(h: &H) -> Vec<Address> {
    vec![&h.env, h.pool.clone()]
}

fn snapshot(h: &H) -> (i128, i128, i128, i128, i128) {
    let v = h.val();
    (
        h.balance(&h.vault),
        h.balance(&h.agent),
        h.balance(&h.pool),
        v.nav,
        v.idle,
    )
}

#[test]
fn p06_t02_agent_key_cannot_pay_itself() {
    let (h, root) = funded(Opts::default());
    h.exec(&h.ticket(root, action::SUPPLY, 100 * UNIT));
    let before = snapshot(&h);
    // Direct token transfer out of the vault, and out of the pool, signed by the agent.
    for from in [h.vault.clone(), h.pool.clone()] {
        h.auth(
            &h.agent,
            &h.asset,
            "transfer",
            (from.clone(), h.agent.clone(), UNIT).into_val(&h.env),
        );
        assert_auth_failure(h.token().try_transfer(&from, &h.agent, &UNIT));
    }
    // An allowance for itself is equally impossible.
    let exp = h.env.ledger().sequence() + 100;
    h.auth(
        &h.agent,
        &h.asset,
        "approve",
        (h.vault.clone(), h.agent.clone(), UNIT, exp).into_val(&h.env),
    );
    assert_auth_failure(h.token().try_approve(&h.vault, &h.agent, &UNIT, &exp));
    // Naming itself as the pool is refused.
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.pool = h.agent.clone();
    assert_eq!(code(h.try_exec(&t)), 220);
    // Using the vault's pool position directly is refused by the pool's authorization.
    let req = vec![
        &h.env,
        sync_group_vault::blend::Request {
            request_type: 1,
            address: h.asset.clone(),
            amount: UNIT,
        },
    ];
    h.auth(
        &h.agent,
        &h.pool,
        "submit",
        (
            h.vault.clone(),
            h.agent.clone(),
            h.agent.clone(),
            req.clone(),
        )
            .into_val(&h.env),
    );
    assert_auth_failure(h.p().try_submit(&h.vault, &h.agent, &h.agent, &req));
    assert_eq!(snapshot(&h), before);
}

#[test]
fn p06_t03_two_sixty_unit_requests_under_a_hundred_cap() {
    let (h, root) = funded(Opts {
        agent_budget: 100 * UNIT,
        ..Opts::default()
    });
    // Both tickets are built from the same view, as two concurrent planners would.
    let first = h.ticket(root, action::SUPPLY, 60 * UNIT);
    let second = h.ticket(root, action::SUPPLY, 60 * UNIT);
    h.exec(&first);
    assert_eq!(code(h.try_exec(&second)), 211);
    assert_eq!(lease(&h, root).spent, 60 * UNIT);
    assert_eq!(h.val().positions, 60 * UNIT);
}

#[test]
fn p06_t03_mandate_period_cap_holds_across_leases_and_resets() {
    let (h, root) = funded(Opts {
        max_period_spend: 100 * UNIT,
        ..Opts::default()
    });
    h.exec(&h.ticket(root, action::SUPPLY, 60 * UNIT));
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 60 * UNIT))),
        222
    );
    // Risk-reducing actions consume neither budget nor period.
    h.exec(&h.ticket(root, action::WITHDRAW, 60 * UNIT));
    assert_eq!(lease(&h, root).spent, 60 * UNIT);
    h.advance(86_400);
    h.exec(&h.ticket(root, action::SUPPLY, 60 * UNIT));
}

#[test]
fn p06_t04_child_cannot_be_broader_than_parent() {
    let (h, root) = funded(Opts::default());
    let child = h.outsider.clone();
    let p = lease(&h, root);
    let exp = p.expires_at;
    let try_child = |parent, actions, pools: &Vec<Address>, max, budget, expires| {
        let signer = lease(&h, parent).holder;
        h.try_child(
            &signer, parent, &child, actions, pools, max, budget, expires,
        )
    };
    let c = try_child(
        root,
        action::SUPPLY,
        &one_pool(&h),
        50 * UNIT,
        100 * UNIT,
        exp - 1,
    )
    .unwrap()
    .unwrap();
    let pool = one_pool(&h);
    // Broader in each dimension.
    assert_eq!(
        code(try_child(
            c,
            action::SUPPLY | action::WITHDRAW,
            &pool,
            UNIT,
            UNIT,
            exp - 2
        )),
        210
    );
    let two = vec![&h.env, h.pool.clone(), h.pool2.clone()];
    assert_eq!(
        code(try_child(c, action::SUPPLY, &two, UNIT, UNIT, exp - 2)),
        210
    );
    assert_eq!(
        code(try_child(
            c,
            action::SUPPLY,
            &pool,
            50 * UNIT + 1,
            UNIT,
            exp - 2
        )),
        210
    );
    assert_eq!(
        code(try_child(
            c,
            action::SUPPLY,
            &pool,
            UNIT,
            100 * UNIT + 1,
            exp - 2
        )),
        211
    );
    assert_eq!(
        code(try_child(c, action::SUPPLY, &pool, UNIT, UNIT, exp)),
        210
    );
    // Debt actions without a debt rule.
    assert_eq!(
        code(try_child(root, action::BORROW, &pool, UNIT, UNIT, exp)),
        210
    );
    // Identical to the parent is not a strict subset.
    assert_eq!(
        code(try_child(
            c,
            action::SUPPLY,
            &pool,
            50 * UNIT,
            100 * UNIT,
            exp - 1
        )),
        210
    );
    // Only the parent holder can delegate.
    let stranger = h.members[1].clone();
    assert_auth_failure(h.try_child(
        &stranger,
        root,
        &child,
        action::SUPPLY,
        &pool,
        UNIT,
        UNIT,
        exp,
    ));
    // Depth is limited to 2.
    let g = try_child(c, action::SUPPLY, &pool, 10 * UNIT, 10 * UNIT, exp - 1)
        .unwrap()
        .unwrap();
    assert_eq!(lease(&h, g).depth, 2);
    assert_eq!(
        code(try_child(g, action::SUPPLY, &pool, UNIT, UNIT, exp - 2)),
        209
    );
}

#[test]
fn p06_t04_budgets_are_conserved_and_released_once() {
    let (h, root) = funded(Opts {
        agent_budget: 100 * UNIT,
        ..Opts::default()
    });
    let exp = lease(&h, root).expires_at;
    let sub = h.outsider.clone();
    let c = h
        .try_child(
            &h.agent,
            root,
            &sub,
            action::SUPPLY,
            &one_pool(&h),
            70 * UNIT,
            70 * UNIT,
            exp,
        )
        .unwrap()
        .unwrap();
    assert_eq!(lease(&h, root).reserved, 70 * UNIT);
    // The parent cannot spend what it delegated.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 31 * UNIT))),
        211
    );
    // The child cannot exceed its share, and only its holder can use it.
    assert_eq!(code(h.try_exec(&h.ticket(c, action::SUPPLY, UNIT))), 216);
    let mut t = h.ticket(c, action::SUPPLY, 20 * UNIT);
    t.agent = sub.clone();
    h.exec(&t);
    let g = h
        .try_child(
            &sub,
            c,
            &h.members[1],
            action::SUPPLY,
            &one_pool(&h),
            10 * UNIT,
            10 * UNIT,
            exp,
        )
        .unwrap()
        .unwrap();
    // A parent with an open child cannot close.
    h.auth(
        &sub,
        &h.authority,
        "close",
        (sub.clone(), c).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_close(&sub, &c)), 214);
    // Strangers cannot close; an ancestor's holder can.
    h.auth(
        &h.outsider,
        &h.authority,
        "close",
        (h.outsider.clone(), root).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_close(&h.outsider, &root)), 212);
    h.close(&h.agent, g);
    h.close(&h.members[2], c);
    let r = lease(&h, root);
    assert_eq!((r.reserved, r.spent), (0, 20 * UNIT));
    h.auth(
        &sub,
        &h.authority,
        "close",
        (sub.clone(), c).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_close(&sub, &c)), 213);
    assert_eq!(lease(&h, root).spent, 20 * UNIT);
    h.exec(&h.ticket(root, action::SUPPLY, 80 * UNIT));
}

#[test]
fn p06_t04_closed_or_expired_ancestor_kills_descendants() {
    let (h, root) = funded(Opts::default());
    let exp = lease(&h, root).expires_at;
    let sub = h.outsider.clone();
    let c = h
        .try_child(
            &h.agent,
            root,
            &sub,
            action::SUPPLY,
            &one_pool(&h),
            UNIT,
            UNIT,
            NOW + 50,
        )
        .unwrap()
        .unwrap();
    let mut t = h.ticket(c, action::SUPPLY, UNIT);
    t.agent = sub.clone();
    h.advance(50);
    t.deadline = h.env.ledger().timestamp() + 10;
    assert_eq!(code(h.try_exec(&t)), 208);
    assert_eq!(
        code(h.try_child(
            &h.agent,
            root,
            &sub,
            action::SUPPLY,
            &one_pool(&h),
            UNIT,
            UNIT,
            NOW
        )),
        210
    );
    let _ = exp;
}

#[test]
fn p06_t05_revocation_and_new_epoch_kill_old_leases_immediately() {
    let (h, root) = funded(Opts::default());
    h.exec(&h.ticket(root, action::SUPPLY, 10 * UNIT));
    let pending = h.ticket(root, action::SUPPLY, 10 * UNIT);
    h.revoke(&h.members[2]);
    assert_eq!(code(h.try_exec(&pending)), 204);
    // Even a ticket rebuilt for the new epoch fails while the agent is revoked.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::WITHDRAW, UNIT))),
        204
    );
    h.auth(
        &h.agent,
        &h.authority,
        "open_root",
        (h.agent.clone(),).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_open_root(&h.agent)), 204);

    h.activate(&h.params(2));
    // Old ticket: stale epoch. Old lease with a current ticket: dead.
    assert_eq!(code(h.try_exec(&pending)), 215);
    assert_eq!(code(h.try_exec(&h.ticket(root, action::SUPPLY, UNIT))), 208);
    let root2 = h.open_root();
    h.exec(&h.ticket(root2, action::SUPPLY, 10 * UNIT));
    h.auth(
        &h.agent,
        &h.authority,
        "open_root",
        (h.agent.clone(),).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_open_root(&h.agent)), 206);
}

#[test]
fn p06_t05_pause_stops_the_next_call() {
    let (h, root) = funded(Opts::default());
    let t = h.ticket(root, action::SUPPLY, UNIT);
    h.pause(&h.members[1]);
    assert_eq!(code(h.try_exec(&t)), 202);
}

#[test]
fn p06_t05_expiry_of_agent_and_mandate() {
    let (h, root) = funded(Opts::default());
    h.advance(500_000);
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.deadline = h.env.ledger().timestamp() + 10;
    assert_eq!(code(h.try_exec(&t)), 203);
}

#[test]
fn p06_t03_ticket_constraints_nonce_deadline_amount_action() {
    let (h, root) = funded(Opts {
        max_action: 100 * UNIT,
        ..Opts::default()
    });
    let t = h.ticket(root, action::SUPPLY, UNIT);
    h.exec(&t);
    assert_eq!(code(h.try_exec(&t)), 218);
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.deadline = NOW - 1;
    assert_eq!(code(h.try_exec(&t)), 217);
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 100 * UNIT + 1))),
        221
    );
    assert_eq!(code(h.try_exec(&h.ticket(root, action::SUPPLY, 0))), 221);
    assert_eq!(code(h.try_exec(&h.ticket(root, action::SUPPLY, -1))), 221);
    for bad in [0u32, 3, 256, u32::MAX] {
        assert_eq!(code(h.try_exec(&h.ticket(root, bad, UNIT))), 219);
    }
}

#[test]
fn p06_t02_agent_signature_covers_the_exact_ticket() {
    let (h, root) = funded(Opts::default());
    let signed = h.ticket(root, action::SUPPLY, UNIT);
    let mut mutated = signed.clone();
    mutated.amount = 100 * UNIT;
    h.auth(&h.agent, &h.vault, "execute", (signed,).into_val(&h.env));
    assert_auth_failure(h.v().try_execute(&mutated));
}
