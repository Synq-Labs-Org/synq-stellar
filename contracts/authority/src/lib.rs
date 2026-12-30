#![no_std]
//! Scoped, budgeted agent leases. No admin, owner, upgrade or sweep function.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env, Vec,
};
use sync_common::{
    action, bump_instance, get, put, ActiveMandate, Lease, MandateClient, Ticket, MAX_LEASE_DEPTH,
    MAX_RULE_POOLS,
};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    NoMandate = 201,
    Paused = 202,
    Expired = 203,
    AgentRevoked = 204,
    NotAgent = 205,
    RootExists = 206,
    NoLease = 207,
    LeaseDead = 208,
    TooDeep = 209,
    NotSubset = 210,
    OverBudget = 211,
    NotAllowed = 212,
    AlreadyClosed = 213,
    OpenChildren = 214,
    StaleMandate = 215,
    NotHolder = 216,
    DeadlinePassed = 217,
    NonceUsed = 218,
    ActionNotAllowed = 219,
    PoolNotAllowed = 220,
    BadAmount = 221,
    PeriodCap = 222,
    Overflow = 223,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Mandate,
    Vault,
    Lease(u64),
    NextId,
    OpenChildren(u64),
    Root(u32),
    Nonce(Address, BytesN<32>),
    Period,
    /// Set once `close` has moved the lease's budget back to its parent.
    Closed(u64),
}

#[contracttype]
#[derive(Clone)]
pub struct PeriodUse {
    pub start: u64,
    pub used: i128,
}

#[contractevent]
pub struct LeaseOpened {
    #[topic]
    pub id: u64,
    pub holder: Address,
    pub parent: Option<u64>,
    pub budget: i128,
}

#[contractevent]
pub struct LeaseClosed {
    #[topic]
    pub id: u64,
    pub spent: i128,
}

#[contractevent]
pub struct LeaseRevoked {
    #[topic]
    pub id: u64,
    pub caller: Address,
}

#[contractevent]
pub struct Consumed {
    #[topic]
    pub lease: u64,
    pub nonce: BytesN<32>,
    pub action: u32,
    pub amount: i128,
}

fn address(env: &Env, key: Key) -> Address {
    bump_instance(env);
    env.storage()
        .instance()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(env, Error::NoMandate))
}

fn active(env: &Env) -> ActiveMandate {
    MandateClient::new(env, &address(env, Key::Mandate))
        .active()
        .unwrap_or_else(|| panic_with_error!(env, Error::NoMandate))
}

/// Active, unpaused, unexpired and with a live agent.
fn open_mandate(env: &Env) -> ActiveMandate {
    let a = active(env);
    if a.paused {
        panic_with_error!(env, Error::Paused);
    }
    let now = env.ledger().timestamp();
    if now >= a.params.expires_at {
        panic_with_error!(env, Error::Expired);
    }
    if a.agent_revoked {
        panic_with_error!(env, Error::AgentRevoked);
    }
    if now >= a.params.agent_expires_at {
        panic_with_error!(env, Error::Expired);
    }
    a
}

fn load(env: &Env, id: u64) -> Lease {
    get(env, &Key::Lease(id)).unwrap_or_else(|| panic_with_error!(env, Error::NoLease))
}

/// The lease and every ancestor must be unrevoked, unexpired and bound to the current mandate epoch.
fn require_live(env: &Env, lease: &Lease, a: &ActiveMandate) {
    let now = env.ledger().timestamp();
    let mut cur = lease.clone();
    loop {
        if cur.revoked
            || now >= cur.expires_at
            || cur.epoch != a.epoch
            || cur.mandate_hash != a.hash
        {
            panic_with_error!(env, Error::LeaseDead);
        }
        match cur.parent {
            Some(p) => cur = load(env, p),
            None => return,
        }
    }
}

fn available(env: &Env, l: &Lease) -> i128 {
    l.budget
        .checked_sub(l.reserved)
        .and_then(|v| v.checked_sub(l.spent))
        .unwrap_or_else(|| panic_with_error!(env, Error::Overflow))
}

fn add(env: &Env, a: i128, b: i128) -> i128 {
    a.checked_add(b)
        .unwrap_or_else(|| panic_with_error!(env, Error::Overflow))
}

fn next_id(env: &Env) -> u64 {
    let id: u64 = env.storage().instance().get(&Key::NextId).unwrap_or(1u64);
    let next = id
        .checked_add(1)
        .unwrap_or_else(|| panic_with_error!(env, Error::Overflow));
    env.storage().instance().set(&Key::NextId, &next);
    id
}

/// The lease holder, an ancestor's holder or an active member.
fn require_controller(env: &Env, caller: &Address, l: &Lease) {
    let mut allowed = &l.holder == caller;
    let mut up = l.parent;
    while let Some(id) = up {
        let anc = load(env, id);
        allowed |= &anc.holder == caller;
        up = anc.parent;
    }
    if !allowed {
        allowed = active(env).params.members.contains(caller);
    }
    if !allowed {
        panic_with_error!(env, Error::NotAllowed);
    }
}

#[contract]
pub struct Authority;

#[contractimpl]
impl Authority {
    pub fn __constructor(env: Env, mandate: Address, vault: Address) {
        env.storage().instance().set(&Key::Mandate, &mandate);
        env.storage().instance().set(&Key::Vault, &vault);
        bump_instance(&env);
    }

    pub fn open_root(env: Env, agent: Address) -> u64 {
        agent.require_auth();
        let a = open_mandate(&env);
        if agent != a.params.agent {
            panic_with_error!(&env, Error::NotAgent);
        }
        if get::<_, u64>(&env, &Key::Root(a.epoch)).is_some() {
            panic_with_error!(&env, Error::RootExists);
        }
        let mut pools = Vec::new(&env);
        for r in a.params.pools.iter() {
            pools.push_back(r.pool);
        }
        let actions = if a.params.debt.0.is_some() {
            action::NON_DEBT | action::DEBT
        } else {
            action::NON_DEBT
        };
        let id = next_id(&env);
        let lease = Lease {
            id,
            parent: None,
            depth: 0,
            holder: agent.clone(),
            mandate_hash: a.hash.clone(),
            epoch: a.epoch,
            actions,
            pools,
            max_action: a.params.max_action,
            budget: a.params.agent_budget,
            reserved: 0,
            spent: 0,
            expires_at: a.params.agent_expires_at.min(a.params.expires_at),
            revoked: false,
        };
        put(&env, &Key::Lease(id), &lease);
        put(&env, &Key::Root(a.epoch), &id);
        LeaseOpened {
            id,
            holder: agent,
            parent: None,
            budget: lease.budget,
        }
        .publish(&env);
        id
    }

    #[allow(clippy::too_many_arguments)]
    pub fn open_child(
        env: Env,
        parent: u64,
        holder: Address,
        actions: u32,
        pools: Vec<Address>,
        max_action: i128,
        budget: i128,
        expires_at: u64,
    ) -> u64 {
        bump_instance(&env);
        let mut p = load(&env, parent);
        p.holder.require_auth();
        let a = open_mandate(&env);
        require_live(&env, &p, &a);
        if p.depth >= MAX_LEASE_DEPTH {
            panic_with_error!(&env, Error::TooDeep);
        }
        if pools.is_empty() || pools.len() > MAX_RULE_POOLS {
            panic_with_error!(&env, Error::NotSubset);
        }
        let mut seen: Vec<Address> = Vec::new(&env);
        for pool in pools.iter() {
            if !p.pools.contains(&pool) || seen.contains(&pool) {
                panic_with_error!(&env, Error::NotSubset);
            }
            seen.push_back(pool);
        }
        if actions == 0
            || actions & !p.actions != 0
            || max_action <= 0
            || max_action > p.max_action
            || expires_at <= env.ledger().timestamp()
            || expires_at > p.expires_at
        {
            panic_with_error!(&env, Error::NotSubset);
        }
        if budget < 0 || budget > available(&env, &p) {
            panic_with_error!(&env, Error::OverBudget);
        }
        // "Strict subset": the child must be narrower than the parent in at least one dimension.
        if actions == p.actions
            && pools.len() == p.pools.len()
            && max_action == p.max_action
            && budget == p.budget
            && expires_at == p.expires_at
        {
            panic_with_error!(&env, Error::NotSubset);
        }
        let id = next_id(&env);
        let child = Lease {
            id,
            parent: Some(parent),
            depth: p.depth + 1,
            holder: holder.clone(),
            mandate_hash: p.mandate_hash.clone(),
            epoch: p.epoch,
            actions,
            pools,
            max_action,
            budget,
            reserved: 0,
            spent: 0,
            expires_at,
            revoked: false,
        };
        p.reserved = add(&env, p.reserved, budget);
        let open: u32 = get(&env, &Key::OpenChildren(parent)).unwrap_or(0);
        put(&env, &Key::OpenChildren(parent), &(open + 1));
        put(&env, &Key::Lease(parent), &p);
        put(&env, &Key::Lease(id), &child);
        LeaseOpened {
            id,
            holder,
            parent: Some(parent),
            budget,
        }
        .publish(&env);
        id
    }

    /// Kills the lease and its subtree at once, even with open children. The budget stays reserved in
    /// the parent until `close`.
    pub fn revoke(env: Env, caller: Address, lease: u64) {
        caller.require_auth();
        bump_instance(&env);
        let mut l = load(&env, lease);
        if l.revoked {
            panic_with_error!(&env, Error::AlreadyClosed);
        }
        require_controller(&env, &caller, &l);
        l.revoked = true;
        put(&env, &Key::Lease(lease), &l);
        LeaseRevoked { id: lease, caller }.publish(&env);
    }

    /// Revokes the lease if needed and settles its budget into the parent, exactly once.
    pub fn close(env: Env, caller: Address, lease: u64) {
        caller.require_auth();
        bump_instance(&env);
        let mut l = load(&env, lease);
        let closed = Key::Closed(lease);
        if get::<_, bool>(&env, &closed).is_some() {
            panic_with_error!(&env, Error::AlreadyClosed);
        }
        require_controller(&env, &caller, &l);
        if get::<_, u32>(&env, &Key::OpenChildren(lease)).unwrap_or(0) != 0 {
            panic_with_error!(&env, Error::OpenChildren);
        }
        l.revoked = true;
        put(&env, &Key::Lease(lease), &l);
        put(&env, &closed, &true);
        if let Some(pid) = l.parent {
            let mut p = load(&env, pid);
            p.reserved = p
                .reserved
                .checked_sub(l.budget)
                .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow));
            p.spent = add(&env, p.spent, l.spent);
            put(&env, &Key::Lease(pid), &p);
            let open: u32 = get(&env, &Key::OpenChildren(pid)).unwrap_or(0);
            put(
                &env,
                &Key::OpenChildren(pid),
                &open
                    .checked_sub(1)
                    .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow)),
            );
        }
        LeaseClosed {
            id: lease,
            spent: l.spent,
        }
        .publish(&env);
    }

    /// Only the vault can spend a ticket. The order of checks follows the ABI.
    pub fn consume(env: Env, ticket: Ticket) {
        address(&env, Key::Vault).require_auth();
        let a = active(&env);
        let now = env.ledger().timestamp();
        if a.paused {
            panic_with_error!(&env, Error::Paused);
        }
        if now >= a.params.expires_at {
            panic_with_error!(&env, Error::Expired);
        }
        if a.agent_revoked {
            panic_with_error!(&env, Error::AgentRevoked);
        }
        if ticket.mandate_hash != a.hash || ticket.epoch != a.epoch {
            panic_with_error!(&env, Error::StaleMandate);
        }
        if now >= a.params.agent_expires_at {
            panic_with_error!(&env, Error::Expired);
        }
        let mut l = load(&env, ticket.lease);
        require_live(&env, &l, &a);
        if l.holder != ticket.agent {
            panic_with_error!(&env, Error::NotHolder);
        }
        if now > ticket.deadline {
            panic_with_error!(&env, Error::DeadlinePassed);
        }
        let nonce_key = Key::Nonce(ticket.agent.clone(), ticket.nonce.clone());
        if get::<_, bool>(&env, &nonce_key).is_some() {
            panic_with_error!(&env, Error::NonceUsed);
        }
        if !action::is_single(ticket.action) || l.actions & ticket.action == 0 {
            panic_with_error!(&env, Error::ActionNotAllowed);
        }
        if !l.pools.contains(&ticket.pool) || a.rule(&ticket.pool).is_none() {
            panic_with_error!(&env, Error::PoolNotAllowed);
        }
        if ticket.amount <= 0 || ticket.amount > l.max_action || ticket.amount > a.params.max_action
        {
            panic_with_error!(&env, Error::BadAmount);
        }
        if action::consumes_budget(ticket.action) {
            if ticket.amount > available(&env, &l) {
                panic_with_error!(&env, Error::OverBudget);
            }
            let mut period: PeriodUse = get(&env, &Key::Period).unwrap_or(PeriodUse {
                start: now,
                used: 0,
            });
            if now.saturating_sub(period.start) >= a.params.period_secs {
                period = PeriodUse {
                    start: now,
                    used: 0,
                };
            }
            period.used = add(&env, period.used, ticket.amount);
            if period.used > a.params.max_period_spend {
                panic_with_error!(&env, Error::PeriodCap);
            }
            put(&env, &Key::Period, &period);
            l.spent = add(&env, l.spent, ticket.amount);
            put(&env, &Key::Lease(l.id), &l);
        }
        put(&env, &nonce_key, &true);
        Consumed {
            lease: l.id,
            nonce: ticket.nonce,
            action: ticket.action,
            amount: ticket.amount,
        }
        .publish(&env);
    }

    /// Read-only helper: a lease record by id.
    pub fn lease(env: Env, id: u64) -> Option<Lease> {
        bump_instance(&env);
        get(&env, &Key::Lease(id))
    }
}
