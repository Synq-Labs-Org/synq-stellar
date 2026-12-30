//! Where the agent identity and the spending caps of `execute` are enforced. The vault checks its
//! mandate's state (pause, expiry, revocation, hash, pool, code) and leaves who trades and how much
//! to the authority it was constructed with. So both hold only while vault, authority and mandate
//! name each other. Real Mandate, Authority and GroupVault; `FixturePool` as the venue.

use soroban_sdk::{contract, contractimpl, symbol_short, Address, Env, IntoVal};
use sync_authority::Authority;
use sync_common::{action, ActiveMandate, Ticket};
use sync_tests::*;

/// An authority that accepts every ticket.
#[contract]
struct Permissive;

#[contractimpl]
impl Permissive {
    pub fn consume(_env: Env, _ticket: Ticket) {}
}

/// A mandate that says whatever it was last told to.
#[contract]
struct Hostile;

#[contractimpl]
impl Hostile {
    pub fn set(env: Env, a: ActiveMandate) {
        env.storage().instance().set(&symbol_short!("a"), &a);
    }
    pub fn active(env: Env) -> Option<ActiveMandate> {
        env.storage().instance().get(&symbol_short!("a"))
    }
}

const CAP: i128 = 100 * UNIT;

fn funded() -> H {
    let h = H::with(Opts {
        max_action: CAP,
        max_period_spend: 150 * UNIT,
        agent_budget: 150 * UNIT,
        ..Opts::default()
    });
    h.deposit(&h.members[0], 1_000 * UNIT);
    h
}

/// Wired as the app deploys a group (apps/api/src/adapters/group.ts): the three name each other.
#[test]
fn a_group_wired_to_itself_refuses_another_agent_and_every_cap() {
    let h = funded();
    let root = h.open_root();
    let thief = h.outsider.clone();
    h.auth(
        &thief,
        &h.authority,
        "open_root",
        (thief.clone(),).into_val(&h.env),
    );
    assert_eq!(code(h.a().try_open_root(&thief)), 205);
    let mut stolen = h.ticket(root, action::SUPPLY, UNIT);
    stolen.agent = thief;
    assert_eq!(code(h.try_exec(&stolen)), 216);
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, CAP + 1))),
        221
    );
    h.exec(&h.ticket(root, action::SUPPLY, CAP));
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 60 * UNIT))),
        211
    );
    assert_eq!(h.val().positions, CAP);
}

fn member_stops(h: &H, f: &str) {
    let m = &h.members[0];
    h.auth(m, &h.mandate, f, (m.clone(),).into_val(&h.env));
    match f {
        "pause" => h.m().pause(m),
        _ => h.m().revoke_agent(m),
    }
}

#[test]
fn a_group_wired_to_itself_refuses_another_venue_asset_or_a_direct_consume() {
    let h = funded();
    let root = h.open_root();
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.pool = h.outsider.clone();
    assert_eq!(code(h.try_exec(&t)), 220);
    for act in [action::ENTER, action::EXIT] {
        let mut t = h.ticket(root, act, UNIT);
        t.pool = h.outsider.clone();
        assert_eq!(code(h.try_exec(&t)), 220);
    }
    let mut t = h.ticket(root, action::SUPPLY, UNIT);
    t.asset = h.other_asset.clone();
    assert_eq!(code(h.try_exec(&t)), 330);
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::WITHDRAW, CAP + 1))),
        221
    );
    let t = h.ticket(root, action::SUPPLY, UNIT);
    h.auth(
        &h.agent,
        &h.authority,
        "consume",
        (t.clone(),).into_val(&h.env),
    );
    assert_auth_failure(h.a().try_consume(&t));
    assert_eq!(h.val().positions, 0);
}

#[test]
fn a_group_wired_to_itself_refuses_after_pause_revocation_and_expiry() {
    for (stop, expected) in [("pause", 202), ("revoke_agent", 204)] {
        let h = funded();
        let root = h.open_root();
        let held = h.ticket(root, action::SUPPLY, UNIT);
        member_stops(&h, stop);
        assert_eq!(code(h.try_exec(&held)), expected);
        assert_eq!(
            code(h.try_exec(&h.ticket(root, action::SUPPLY, UNIT))),
            expected
        );
    }
    for mandate_too in [false, true] {
        let h = funded();
        let root = h.open_root();
        let p = h.m().active().unwrap().params;
        let end = if mandate_too {
            p.expires_at
        } else {
            p.agent_expires_at
        };
        h.advance(end - h.env.ledger().timestamp());
        assert_eq!(code(h.try_exec(&h.ticket(root, action::SUPPLY, UNIT))), 203);
    }
}

/// By design (the lease tree of the first spec): the approved agent may hand part of its own lease to
/// an address the members never voted on. It gets no more than the agent had, and members can end it.
#[test]
fn the_approved_agent_may_delegate_a_narrower_lease_that_members_can_end() {
    let h = funded();
    let root = h.open_root();
    let helper = h.outsider.clone();
    let expires = h.m().active().unwrap().params.agent_expires_at;
    let pools = soroban_sdk::vec![&h.env, h.pool.clone()];
    let child = h
        .try_child(
            &h.agent,
            root,
            &helper,
            action::SUPPLY,
            &pools,
            10 * UNIT,
            20 * UNIT,
            expires,
        )
        .unwrap()
        .unwrap();
    let ticket = |amount| {
        let mut t = h.ticket(child, action::SUPPLY, amount);
        t.agent = helper.clone();
        t
    };
    assert_eq!(code(h.try_exec(&ticket(11 * UNIT))), 221);
    h.exec(&ticket(10 * UNIT));
    h.exec(&ticket(10 * UNIT));
    assert_eq!(code(h.try_exec(&ticket(UNIT))), 211);
    // The delegated budget left the agent's own lease: 150 - 20.
    h.exec(&h.ticket(root, action::SUPPLY, CAP));
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::SUPPLY, 31 * UNIT))),
        211
    );
    h.revoke_lease(&h.members[1], child);
    let mut t = ticket(UNIT);
    t.action = action::WITHDRAW;
    assert_eq!(code(h.try_exec(&t)), 208);
}

fn thief_supplies(h: &H, lease: u64, thief: &Address) {
    let mut t = h.ticket(lease, action::SUPPLY, 900 * UNIT);
    t.agent = thief.clone();
    assert_eq!(h.exec(&t), 900 * UNIT);
    assert_eq!(h.val().positions, 900 * UNIT);
}

#[test]
fn the_vault_itself_checks_neither_the_agent_nor_the_caps() {
    let h = funded();
    h.env.register_at(&h.authority, Permissive, ());
    thief_supplies(&h, 1, &h.outsider);
}

/// The genuine authority code, constructed with another mandate: the members' own mandate is
/// untouched and still active, and the vault accepts a trade it never allowed.
#[test]
fn an_authority_reading_another_mandate_lets_its_agent_trade_past_the_members_caps() {
    let h = funded();
    let hostile = h.env.register(Hostile, ());
    let mut told = h.m().active().unwrap();
    told.params.agent = h.outsider.clone();
    told.params.max_action = 1_000 * UNIT;
    told.params.max_period_spend = 1_000 * UNIT;
    told.params.agent_budget = 1_000 * UNIT;
    HostileClient::new(&h.env, &hostile).set(&told);
    h.env
        .register_at(&h.authority, Authority, (hostile, h.vault.clone()));
    h.auth(
        &h.outsider,
        &h.authority,
        "open_root",
        (h.outsider.clone(),).into_val(&h.env),
    );
    let lease = h.a().open_root(&h.outsider);
    thief_supplies(&h, lease, &h.outsider);
}
