#![no_std]
//! One mandate per group. No admin, owner, upgrade or sweep function.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    xdr::ToXdr, Address, BytesN, Env, Vec,
};
use sync_common::{
    bump_instance, get, put, ActiveMandate, MandateParams, Proposal, VaultClient, BPS, MAX_MEMBERS,
    MAX_RULE_POOLS,
};

/// Upper bound for `DebtRule::min_health_bps` (a health factor of 100).
pub const MAX_HEALTH_BPS: u32 = 1_000_000;
/// Upper bound for `oracle_max_dev_bps` (10%): it limits the price of every venue trade.
pub const MAX_ORACLE_DEV_BPS: u32 = 1_000;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    BadFounders = 101,
    NotMember = 102,
    BadVersion = 103,
    BadBinding = 104,
    BadParams = 105,
    NoProposal = 106,
    HashMismatch = 107,
    DeadlinePassed = 108,
    NotVoter = 109,
    AlreadyApproved = 110,
    MissingApproval = 111,
    NoActive = 112,
    Overflow = 113,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub group_id: BytesN<32>,
    pub vault: Address,
    pub authority: Address,
    pub asset: Address,
    pub founders: Vec<Address>,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    LastVersion,
    Active,
    Proposal,
    ProposalSeq,
    HashSeq(BytesN<32>),
    Approval(u32, Address),
    /// Set for good once a version with a `DebtRule` has been active.
    Solo,
    /// Set for good once a version with more than one member has been active.
    Shared,
}

#[contractevent]
pub struct Proposed {
    #[topic]
    pub hash: BytesN<32>,
    pub proposer: Address,
    pub version: u32,
}

#[contractevent]
pub struct Approved {
    #[topic]
    pub hash: BytesN<32>,
    pub member: Address,
}

#[contractevent]
pub struct Activated {
    #[topic]
    pub hash: BytesN<32>,
    pub epoch: u32,
}

#[contractevent]
pub struct Paused {
    #[topic]
    pub member: Address,
    pub epoch: u32,
}

#[contractevent]
pub struct AgentRevoked {
    #[topic]
    pub member: Address,
    pub epoch: u32,
}

fn config(env: &Env) -> Config {
    bump_instance(env);
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| panic_with_error!(env, Error::BadBinding))
}

fn load_active(env: &Env) -> Option<ActiveMandate> {
    get(env, &Key::Active)
}

/// Members of the active mandate, or the founders before the first activation.
fn current_members(env: &Env) -> Vec<Address> {
    match load_active(env) {
        Some(a) => a.params.members,
        None => config(env).founders,
    }
}

fn strictly_ascending(list: &Vec<Address>) -> bool {
    let mut prev: Option<Address> = None;
    for a in list.iter() {
        if let Some(p) = &prev {
            if *p >= a {
                return false;
            }
        }
        prev = Some(a);
    }
    true
}

fn require_member_count(env: &Env, list: &Vec<Address>, err: Error) {
    if list.is_empty() || list.len() > MAX_MEMBERS || !strictly_ascending(list) {
        panic_with_error!(env, err);
    }
}

fn validate(env: &Env, cfg: &Config, p: &MandateParams) {
    if p.group_id != cfg.group_id
        || p.network_id != env.ledger().network_id()
        || p.vault != cfg.vault
        || p.authority != cfg.authority
        || p.asset != cfg.asset
    {
        panic_with_error!(env, Error::BadBinding);
    }
    require_member_count(env, &p.members, Error::BadParams);

    let me = env.current_contract_address();
    let now = env.ledger().timestamp();
    let bps = BPS as u32;
    let mut ok = p.pools.len() <= MAX_RULE_POOLS
        && p.min_liquid_bps <= bps
        && p.oracle_max_dev_bps <= MAX_ORACLE_DEV_BPS
        && p.max_action > 0
        && p.max_period_spend > 0
        && p.period_secs > 0
        && p.agent_budget > 0
        && p.approval_deadline > now
        && p.expires_at > now
        && p.agent_expires_at > now
        && !p.members.contains(&p.agent)
        && p.agent != p.vault
        && p.agent != p.authority
        && p.agent != p.asset
        && p.agent != me;

    let mut prev: Option<Address> = None;
    for r in p.pools.iter() {
        if let Some(q) = &prev {
            ok &= *q < r.pool;
        }
        ok &= r.max_exposure_bps > 0 && r.max_exposure_bps <= bps;
        ok &= r.pool != p.vault && r.pool != p.asset && r.pool != p.authority && r.pool != me;
        prev = Some(r.pool);
    }
    if let Some(d) = &p.debt.0 {
        // Shared money never carries debt: only the sole founder's own vault may borrow.
        ok &= cfg.founders.len() == 1 && p.members == cfg.founders;
        // A health floor is between 1.0 and 100: the 10000 bps upper bound does not apply.
        ok &= d.max_debt > 0
            && (bps..=MAX_HEALTH_BPS).contains(&d.min_health_bps)
            && p.oracle_max_age > 0;
    }
    if !ok {
        panic_with_error!(env, Error::BadParams);
    }
}

/// Shared money never carries debt, across versions too: the vault's debt and a removed member's shares
/// both outlive the version that created them. Once borrowing was allowed the group stays with its one
/// founder; once it was shared it can never borrow.
fn require_solo_history(env: &Env, cfg: &Config, p: &MandateParams) {
    let solo: bool = get(env, &Key::Solo).unwrap_or(false);
    let shared: bool = get(env, &Key::Shared).unwrap_or(false);
    if (solo && p.members != cfg.founders) || (p.debt.0.is_some() && shared) {
        panic_with_error!(env, Error::BadParams);
    }
}

#[contract]
pub struct Mandate;

#[contractimpl]
impl Mandate {
    pub fn __constructor(
        env: Env,
        group_id: BytesN<32>,
        vault: Address,
        authority: Address,
        asset: Address,
        founders: Vec<Address>,
    ) {
        require_member_count(&env, &founders, Error::BadFounders);
        let cfg = Config {
            group_id,
            vault,
            authority,
            asset,
            founders,
        };
        env.storage().instance().set(&Key::Config, &cfg);
        bump_instance(&env);
    }

    pub fn propose(env: Env, proposer: Address, params: MandateParams) -> BytesN<32> {
        proposer.require_auth();
        let cfg = config(&env);
        if !current_members(&env).contains(&proposer) {
            panic_with_error!(&env, Error::NotMember);
        }
        let last: u32 = get(&env, &Key::LastVersion).unwrap_or(0);
        if Some(params.version) != last.checked_add(1) {
            panic_with_error!(&env, Error::BadVersion);
        }
        validate(&env, &cfg, &params);
        require_solo_history(&env, &cfg, &params);
        // Until a mandate is active (not only for version 1) the member set is the founders: otherwise one
        // founder could replace an unapproved version 1 and activate a group without the others.
        if load_active(&env).is_none() && params.members != cfg.founders {
            panic_with_error!(&env, Error::BadParams);
        }
        // The last *proposed* version advances on every proposal, so a replacement needs the next number.
        let hash: BytesN<32> = env.crypto().sha256(&params.clone().to_xdr(&env)).into();
        let seq: u32 = get::<_, u32>(&env, &Key::ProposalSeq)
            .unwrap_or(0)
            .checked_add(1)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow));
        let version = params.version;
        put(&env, &Key::LastVersion, &version);
        put(&env, &Key::ProposalSeq, &seq);
        put(&env, &Key::HashSeq(hash.clone()), &seq);
        put(
            &env,
            &Key::Proposal,
            &Proposal {
                params,
                hash: hash.clone(),
                proposer: proposer.clone(),
            },
        );
        Proposed {
            hash: hash.clone(),
            proposer,
            version,
        }
        .publish(&env);
        hash
    }

    pub fn approve(env: Env, member: Address, hash: BytesN<32>) {
        member.require_auth();
        let cfg = config(&env);
        let proposal = open_proposal(&env, &hash);
        if !is_voter(&env, &cfg, &proposal.params, &member) {
            panic_with_error!(&env, Error::NotVoter);
        }
        let seq: u32 = get(&env, &Key::ProposalSeq).unwrap_or(0);
        let key = Key::Approval(seq, member.clone());
        if get::<_, bool>(&env, &key).unwrap_or(false) {
            panic_with_error!(&env, Error::AlreadyApproved);
        }
        put(&env, &key, &true);
        Approved { hash, member }.publish(&env);
    }

    pub fn activate(env: Env, hash: BytesN<32>) {
        let cfg = config(&env);
        let proposal = open_proposal(&env, &hash);
        let now = env.ledger().timestamp();
        if proposal.params.expires_at <= now {
            panic_with_error!(&env, Error::DeadlinePassed);
        }
        let seq: u32 = get(&env, &Key::ProposalSeq).unwrap_or(0);
        let approved =
            |m: &Address| get::<_, bool>(&env, &Key::Approval(seq, m.clone())).unwrap_or(false);
        for m in proposal.params.members.iter() {
            if !approved(&m) {
                panic_with_error!(&env, Error::MissingApproval);
            }
        }
        require_solo_history(&env, &cfg, &proposal.params);
        if proposal.params.debt.0.is_some() {
            put(&env, &Key::Solo, &true);
        }
        if proposal.params.members.len() > 1 {
            put(&env, &Key::Shared, &true);
        }
        let previous = load_active(&env);
        if let Some(prev) = &previous {
            let vault = VaultClient::new(&env, &cfg.vault);
            for m in prev.params.members.iter() {
                if !proposal.params.members.contains(&m) && vault.shares(&m) != 0 && !approved(&m) {
                    panic_with_error!(&env, Error::MissingApproval);
                }
            }
        }
        let epoch = previous
            .map(|p| p.epoch)
            .unwrap_or(0)
            .checked_add(1)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow));
        put(
            &env,
            &Key::Active,
            &ActiveMandate {
                params: proposal.params,
                hash: hash.clone(),
                epoch,
                paused: false,
                agent_revoked: false,
            },
        );
        env.storage().persistent().remove(&Key::Proposal);
        Activated { hash, epoch }.publish(&env);
    }

    pub fn pause(env: Env, member: Address) {
        let mut active = member_action(&env, &member);
        discard_if_voter(&env, &member);
        active.paused = true;
        put(&env, &Key::Active, &active);
        Paused {
            member,
            epoch: active.epoch,
        }
        .publish(&env);
    }

    pub fn revoke_agent(env: Env, member: Address) {
        let mut active = member_action(&env, &member);
        discard_if_voter(&env, &member);
        active.agent_revoked = true;
        active.epoch = active
            .epoch
            .checked_add(1)
            .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow));
        put(&env, &Key::Active, &active);
        AgentRevoked {
            member,
            epoch: active.epoch,
        }
        .publish(&env);
    }

    pub fn active(env: Env) -> Option<ActiveMandate> {
        bump_instance(&env);
        load_active(&env)
    }

    pub fn proposal(env: Env) -> Option<Proposal> {
        bump_instance(&env);
        get(&env, &Key::Proposal)
    }

    pub fn approved(env: Env, hash: BytesN<32>, member: Address) -> bool {
        bump_instance(&env);
        match get::<_, u32>(&env, &Key::HashSeq(hash)) {
            Some(seq) => get(&env, &Key::Approval(seq, member)).unwrap_or(false),
            None => false,
        }
    }
}

fn open_proposal(env: &Env, hash: &BytesN<32>) -> Proposal {
    let p: Proposal =
        get(env, &Key::Proposal).unwrap_or_else(|| panic_with_error!(env, Error::NoProposal));
    if &p.hash != hash {
        panic_with_error!(env, Error::HashMismatch);
    }
    if env.ledger().timestamp() >= p.params.approval_deadline {
        panic_with_error!(env, Error::DeadlinePassed);
    }
    p
}

/// Whose approval a proposal needs: its own members, and current members who still hold shares.
fn is_voter(env: &Env, cfg: &Config, params: &MandateParams, member: &Address) -> bool {
    params.members.contains(member)
        || (current_members(env).contains(member)
            && VaultClient::new(env, &cfg.vault).shares(member) != 0)
}

/// Approvals cannot be withdrawn, so a voter's stop discards the open proposal: resuming needs new
/// consent. A member being removed without shares has no vote, so their stop must not block the removal.
fn discard_if_voter(env: &Env, member: &Address) {
    if let Some(p) = get::<_, Proposal>(env, &Key::Proposal) {
        if is_voter(env, &config(env), &p.params, member) {
            env.storage().persistent().remove(&Key::Proposal);
        }
    }
}

fn member_action(env: &Env, member: &Address) -> ActiveMandate {
    member.require_auth();
    bump_instance(env);
    let active = load_active(env).unwrap_or_else(|| panic_with_error!(env, Error::NoActive));
    if !active.params.members.contains(member) {
        panic_with_error!(env, Error::NotMember);
    }
    active
}
