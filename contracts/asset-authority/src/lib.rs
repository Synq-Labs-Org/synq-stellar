#![no_std]
//! The agent's budgeted lease, one per asset and mandate epoch. No child leases: the holder is the
//! mandate's agent and nobody else. No admin, owner, upgrade or sweep function.

use asset_common::*;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env, Vec,
};
use sync_common::Ticket;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    NoMandate = 1001,
    Paused = 1002,
    Expired = 1003,
    AgentRevoked = 1004,
    NotAgent = 1005,
    RootExists = 1006,
    NoLease = 1007,
    LeaseDead = 1008,
    OverBudget = 1011,
    NotAllowed = 1012,
    AlreadyClosed = 1013,
    StaleMandate = 1015,
    NotHolder = 1016,
    DeadlinePassed = 1017,
    NonceUsed = 1018,
    ActionNotAllowed = 1019,
    PoolNotAllowed = 1020,
    BadAmount = 1021,
    PeriodCap = 1022,
    Overflow = 1023,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    NextId,
    Lease(u64),
    Root(u32, u32),
    Nonce(Address, BytesN<32>),
    Period(u32),
    Closed(u64),
}

#[contracttype]
#[derive(Clone)]
pub struct PeriodUse {
    pub start: u64,
    pub used: i128,
}

// One event per state change, named as the function, with the active epoch and terms hash.

#[contractevent]
pub struct OpenRoot {
    #[topic]
    pub agent: Address,
    pub lease: u64,
    pub asset: u32,
    pub budget: i128,
    pub expires_at: u64,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Revoke {
    #[topic]
    pub caller: Address,
    pub lease: u64,
    pub spent: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Close {
    #[topic]
    pub caller: Address,
    pub lease: u64,
    pub spent: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Consume {
    #[topic]
    pub agent: Address,
    pub lease: u64,
    pub action: u32,
    pub pool: Address,
    pub asset: u32,
    pub amount: i128,
    pub nonce: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

/// `(mandate, vault)`.
fn config(env: &Env) -> (Address, Address) {
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| fail(env, Error::NoMandate))
}

fn active(env: &Env) -> Active {
    MandateClient::new(env, &config(env).0)
        .active()
        .unwrap_or_else(|| fail(env, Error::NoMandate))
}

/// Active, unpaused, unexpired and with a live agent.
fn open_mandate(env: &Env) -> Active {
    let a = active(env);
    if a.paused {
        fail(env, Error::Paused);
    }
    let now = env.ledger().timestamp();
    if now >= a.params.expires_at {
        fail(env, Error::Expired);
    }
    if a.agent_revoked {
        fail(env, Error::AgentRevoked);
    }
    if now >= a.params.agent_expires_at {
        fail(env, Error::Expired);
    }
    a
}

fn load(env: &Env, id: u64) -> Lease {
    get(env, &Key::Lease(id)).unwrap_or_else(|| fail(env, Error::NoLease))
}

/// The holder or an active member ends a lease. Returns it with the active terms.
fn end_lease(env: &Env, caller: &Address, id: u64, closed: bool) -> (Lease, Active) {
    caller.require_auth();
    let mut l = load(env, id);
    let done = if closed {
        get::<_, bool>(env, &Key::Closed(id)).is_some()
    } else {
        l.revoked
    };
    if done {
        fail(env, Error::AlreadyClosed);
    }
    let a = active(env);
    if caller != &l.holder && !a.params.members.contains(caller) {
        fail(env, Error::NotAllowed);
    }
    l.revoked = true;
    put(env, &Key::Lease(id), &l);
    (l, a)
}

#[contract]
pub struct AssetAuthority;

#[contractimpl]
impl AssetAuthority {
    pub fn __constructor(env: Env, mandate: Address, vault: Address) {
        env.storage()
            .instance()
            .set(&Key::Config, &(mandate, vault));
    }

    pub fn config(env: Env) -> (Address, Address) {
        config(&env)
    }

    pub fn open_root(env: Env, agent: Address, asset: u32) -> u64 {
        agent.require_auth();
        let a = open_mandate(&env);
        if agent != a.params.agent {
            fail(&env, Error::NotAgent);
        }
        if !mode::allows(a.params.mode, asset) {
            fail(&env, Error::NotAllowed);
        }
        let root = Key::Root(a.epoch, asset);
        if get::<_, u64>(&env, &root).is_some() {
            fail(&env, Error::RootExists);
        }
        let terms = a.params.assets.get_unchecked(asset);
        let mut pools = Vec::new(&env);
        for r in a.params.pools.iter() {
            if r.asset == asset {
                pools.push_back(r.pool);
            }
        }
        let mut actions = action::SUPPLY | action::WITHDRAW;
        for payee in a.params.expense_payee.iter() {
            actions |= action::EXPENSE;
            pools.push_back(payee);
        }
        let id: u64 = env.storage().instance().get(&Key::NextId).unwrap_or(1);
        let next = id
            .checked_add(1)
            .unwrap_or_else(|| fail(&env, Error::Overflow));
        env.storage().instance().set(&Key::NextId, &next);
        let lease = Lease {
            id,
            holder: agent.clone(),
            asset,
            mandate_hash: a.hash.clone(),
            epoch: a.epoch,
            actions,
            pools,
            max_action: terms.max_action,
            budget: terms.agent_budget,
            spent: 0,
            expires_at: a.params.agent_expires_at.min(a.params.expires_at),
            revoked: false,
        };
        put(&env, &Key::Lease(id), &lease);
        put(&env, &root, &id);
        OpenRoot {
            agent,
            lease: id,
            asset,
            budget: lease.budget,
            expires_at: lease.expires_at,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
        id
    }

    /// The holder or a member of the active terms.
    pub fn revoke(env: Env, caller: Address, lease: u64) {
        let (l, a) = end_lease(&env, &caller, lease, false);
        Revoke {
            caller,
            lease,
            spent: l.spent,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
    }

    /// As `revoke`, and marks the lease closed. A revoked lease can still be closed once.
    pub fn close(env: Env, caller: Address, lease: u64) {
        let (l, a) = end_lease(&env, &caller, lease, true);
        put(&env, &Key::Closed(lease), &true);
        Close {
            caller,
            lease,
            spent: l.spent,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
    }

    /// Only the vault can spend a ticket.
    pub fn consume(env: Env, ticket: Ticket) {
        config(&env).1.require_auth();
        let a = active(&env);
        let now = env.ledger().timestamp();
        if a.paused {
            fail(&env, Error::Paused);
        }
        if now >= a.params.expires_at {
            fail(&env, Error::Expired);
        }
        if a.agent_revoked {
            fail(&env, Error::AgentRevoked);
        }
        if ticket.mandate_hash != a.hash || ticket.epoch != a.epoch {
            fail(&env, Error::StaleMandate);
        }
        if now >= a.params.agent_expires_at {
            fail(&env, Error::Expired);
        }
        let mut l = load(&env, ticket.lease);
        if l.revoked || now >= l.expires_at || l.epoch != a.epoch || l.mandate_hash != a.hash {
            fail(&env, Error::LeaseDead);
        }
        if l.holder != ticket.agent {
            fail(&env, Error::NotHolder);
        }
        if now > ticket.deadline {
            fail(&env, Error::DeadlinePassed);
        }
        let nonce = Key::Nonce(ticket.agent.clone(), ticket.nonce.clone());
        if get::<_, bool>(&env, &nonce).is_some() {
            fail(&env, Error::NonceUsed);
        }
        let act = ticket.action;
        if act.count_ones() != 1 || l.actions & act == 0 {
            fail(&env, Error::ActionNotAllowed);
        }
        // The target fits the action: the payee for an expense, a mandate pool of this asset otherwise.
        // And the token is the one of the lease's asset.
        let fits = if act == action::EXPENSE {
            a.params.expense_payee.contains(&ticket.pool)
        } else {
            a.params.rule(&ticket.pool, l.asset).is_some()
        };
        if !fits
            || !l.pools.contains(&ticket.pool)
            || a.params.asset_index(&ticket.asset) != Some(l.asset)
        {
            fail(&env, Error::PoolNotAllowed);
        }
        if ticket.amount <= 0 || ticket.amount > l.max_action {
            fail(&env, Error::BadAmount);
        }
        if act != action::WITHDRAW {
            if ticket.amount > l.budget - l.spent {
                fail(&env, Error::OverBudget);
            }
            let key = Key::Period(l.asset);
            let mut period: PeriodUse = get(&env, &key).unwrap_or(PeriodUse {
                start: now,
                used: 0,
            });
            if now.saturating_sub(period.start) >= a.params.period_secs {
                period = PeriodUse {
                    start: now,
                    used: 0,
                };
            }
            period.used = period
                .used
                .checked_add(ticket.amount)
                .unwrap_or_else(|| fail(&env, Error::Overflow));
            if period.used > a.params.assets.get_unchecked(l.asset).max_period_spend {
                fail(&env, Error::PeriodCap);
            }
            put(&env, &key, &period);
            l.spent += ticket.amount;
            put(&env, &Key::Lease(l.id), &l);
        }
        put(&env, &nonce, &true);
        Consume {
            agent: ticket.agent,
            lease: l.id,
            action: act,
            pool: ticket.pool,
            asset: l.asset,
            amount: ticket.amount,
            nonce: ticket.nonce,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
    }

    pub fn lease(env: Env, id: u64) -> Option<Lease> {
        get(&env, &Key::Lease(id))
    }

    /// The root lease of `asset` in `epoch`.
    pub fn root(env: Env, epoch: u32, asset: u32) -> Option<u64> {
        get(&env, &Key::Root(epoch, asset))
    }

    /// Anyone may call: extends the instance, the code and the live entries.
    pub fn keep_alive(env: Env) {
        extend_instance(&env);
        let epoch = match MandateClient::new(&env, &config(&env).0).active() {
            Some(a) => a.epoch,
            None => return,
        };
        for asset in [USDC, XLM] {
            extend(&env, &Key::Period(asset));
            let root = Key::Root(epoch, asset);
            if let Some(id) = get::<_, u64>(&env, &root) {
                extend(&env, &root);
                extend(&env, &Key::Lease(id));
            }
        }
    }
}
