#![no_std]
//! One mandate per asset group. No admin, owner, upgrade or sweep function. The links to the vault and
//! the authority are fixed at construction and checked from both sides, with their code, at activation.

use asset_common::*;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    xdr::ToXdr, Address, BytesN, Env, Executable, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    BadFounders = 901,
    NotMember = 902,
    BadVersion = 903,
    BadBinding = 904,
    BadParams = 905,
    NoProposal = 906,
    HashMismatch = 907,
    DeadlinePassed = 908,
    NotVoter = 909,
    AlreadyApproved = 910,
    MissingApproval = 911,
    NoActive = 912,
    Overflow = 913,
    HolderWait = 914,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub group_id: BytesN<32>,
    pub vault: Address,
    pub authority: Address,
    pub mode: u32,
    pub usdc: Address,
    pub xlm: Address,
    pub founders: Vec<Address>,
    pub vault_hash: BytesN<32>,
    pub authority_hash: BytesN<32>,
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
}

/// What `activate` stored: the active terms, the proposal whose approvals are the approved set, and when.
#[contracttype]
#[derive(Clone)]
struct Version {
    active: Active,
    seq: u32,
    since: u64,
}

// One event per state change, named as the function. `epoch` and `mandate` are the active ones after
// the change, zero before anything is active.

#[contractevent]
pub struct Propose {
    #[topic]
    pub proposer: Address,
    pub hash: BytesN<32>,
    pub version: u32,
    pub proposed_at: u64,
    pub approval_deadline: u64,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Approve {
    #[topic]
    pub member: Address,
    pub hash: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Activate {
    pub hash: BytesN<32>,
    pub version: u32,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Pause {
    #[topic]
    pub member: Address,
    pub proposal_removed: bool,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct RevokeAgent {
    #[topic]
    pub member: Address,
    pub proposal_removed: bool,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| fail(env, Error::BadBinding))
}

fn load_version(env: &Env) -> Option<Version> {
    get(env, &Key::Active)
}

fn load_active(env: &Env) -> Option<Active> {
    load_version(env).map(|v| v.active)
}

/// The epoch and terms hash an event carries.
fn stamp(env: &Env) -> (u32, BytesN<32>) {
    match load_active(env) {
        Some(a) => (a.epoch, a.hash),
        None => (0, BytesN::from_array(env, &[0; 32])),
    }
}

/// A `G...` account, not a contract.
fn is_account(a: &Address) -> bool {
    let text = a.to_string();
    let mut bytes = [0u8; 56];
    if text.len() as usize != bytes.len() {
        return false;
    }
    text.copy_into_slice(&mut bytes);
    bytes[0] == b'G'
}

/// Members of the active terms, or the founders before the first activation.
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

fn members_ok(list: &Vec<Address>) -> bool {
    !list.is_empty() && list.len() <= MAX_MEMBERS && strictly_ascending(list)
}

fn price_ok(p: &PriceTerms) -> bool {
    let amounts =
        p.op.amount >= 0 && p.op.amount <= p.member.amount && p.member.amount <= p.period.amount;
    p.reflector_max_age <= MAX_REFLECTOR_AGE
        && p.xlm_max_age <= MAX_CHAINLINK_XLM_AGE
        && p.usdc_max_age <= MAX_CHAINLINK_USDC_AGE
        && p.max_divergence_bps <= MAX_DIVERGENCE_BPS
        && (MIN_HAIRCUT_BPS..=MAX_HAIRCUT_BPS).contains(&p.haircut_bps)
        && p.min_rate > 0
        && p.min_rate < p.max_rate
        && amounts
        && p.op.bps <= p.member.bps
        && p.member.bps <= p.period.bps
        && p.period.bps <= MAX_PRICED_PERIOD_BPS
        && p.period.bps <= p.life_bps
        && p.life_bps <= MAX_PRICED_LIFE_BPS
        && p.xlm_min_bps <= p.xlm_max_bps
        && i128::from(p.xlm_max_bps) <= BPS
}

fn terms_ok(mode_: u32, asset: u32, t: &AssetTerms) -> bool {
    let amounts = [
        t.max_action,
        t.max_period_spend,
        t.agent_budget,
        t.expense_max_op,
        t.expense_max_period,
    ];
    if mode::allows(mode_, asset) {
        amounts.iter().all(|v| *v >= 0) && i128::from(t.min_liquid_bps) <= BPS
    } else {
        amounts.iter().all(|v| *v == 0) && t.min_liquid_bps == 0
    }
}

fn validate(env: &Env, cfg: &Config, p: &Params) {
    if p.group_id != cfg.group_id
        || p.network_id != env.ledger().network_id()
        || p.vault != cfg.vault
        || p.authority != cfg.authority
        || p.mode != cfg.mode
        || p.usdc != cfg.usdc
        || p.xlm != cfg.xlm
    {
        fail(env, Error::BadBinding);
    }
    let me = env.current_contract_address();
    let now = env.ledger().timestamp();
    let fixed = [&p.vault, &p.authority, &p.usdc, &p.xlm, &me];
    let mut ok = p.schema == 1
        && members_ok(&p.members)
        && p.assets.len() == 2
        && p.pools.len() <= 2 * MAX_POOLS_PER_ASSET
        && p.price.len() == u32::from(p.mode == mode::MIXED)
        && p.expense_payee.len() <= 1
        && p.period_secs >= MIN_PERIOD_SECS
        && p.approval_deadline > now
        && p.expires_at > now
        && p.agent_expires_at > now
        && is_account(&p.agent)
        && !p.members.contains(&p.agent)
        && !fixed.contains(&&p.agent);
    for (i, t) in p.assets.iter().enumerate() {
        ok &= terms_ok(p.mode, i as u32, &t);
    }
    let mut prev: Option<(Address, u32)> = None;
    let mut per_asset = [0u32; 2];
    for r in p.pools.iter() {
        if let Some(q) = &prev {
            ok &= *q < (r.pool.clone(), r.asset);
        }
        if mode::allows(p.mode, r.asset) {
            per_asset[r.asset as usize] += 1;
        } else {
            ok = false;
        }
        ok &= r.max_exposure_bps > 0 && i128::from(r.max_exposure_bps) <= BPS;
        ok &= !fixed.contains(&&r.pool);
        prev = Some((r.pool, r.asset));
    }
    ok &= per_asset.iter().all(|n| *n <= MAX_POOLS_PER_ASSET);
    for t in p.price.iter() {
        ok &= price_ok(&t);
    }
    for payee in p.expense_payee.iter() {
        ok &=
            !fixed.contains(&&payee) && payee != p.agent && p.pools.iter().all(|r| r.pool != payee);
    }
    if !ok {
        fail(env, Error::BadParams);
    }
}

/// The vault and the authority run the pinned code and name this mandate and each other.
fn require_wiring(env: &Env, cfg: &Config) {
    let me = env.current_contract_address();
    if cfg.vault.executable() != Some(Executable::Wasm(cfg.vault_hash.clone()))
        || cfg.authority.executable() != Some(Executable::Wasm(cfg.authority_hash.clone()))
    {
        fail(env, Error::BadBinding);
    }
    let v = VaultClient::new(env, &cfg.vault).config();
    if v.mandate != me
        || v.authority != cfg.authority
        || v.mode != cfg.mode
        || v.usdc != cfg.usdc
        || v.xlm != cfg.xlm
        || AuthorityClient::new(env, &cfg.authority).config() != (me, cfg.vault.clone())
    {
        fail(env, Error::BadBinding);
    }
}

fn open_proposal(env: &Env, hash: &BytesN<32>) -> Proposal {
    let p: Proposal = get(env, &Key::Proposal).unwrap_or_else(|| fail(env, Error::NoProposal));
    if &p.hash != hash {
        fail(env, Error::HashMismatch);
    }
    if env.ledger().timestamp() >= p.params.approval_deadline {
        fail(env, Error::DeadlinePassed);
    }
    p
}

/// Whose approval a proposal can use: its members and whoever holds shares.
fn is_voter(env: &Env, cfg: &Config, params: &Params, member: &Address) -> bool {
    params.members.contains(member) || VaultClient::new(env, &cfg.vault).shares(member) > 0
}

/// A member of the active terms (a founder before the first), with or without shares. Their stop also
/// discards an open proposal they have a vote on: approvals cannot be withdrawn. Returns whether it did.
fn stop(env: &Env, member: &Address) -> bool {
    member.require_auth();
    if !current_members(env).contains(member) {
        fail(env, Error::NotMember);
    }
    if let Some(p) = get::<_, Proposal>(env, &Key::Proposal) {
        if is_voter(env, &config(env), &p.params, member) {
            env.storage().persistent().remove(&Key::Proposal);
            return true;
        }
    }
    false
}

#[contract]
pub struct AssetMandate;

#[contractimpl]
impl AssetMandate {
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        group_id: BytesN<32>,
        vault: Address,
        vault_hash: BytesN<32>,
        authority: Address,
        authority_hash: BytesN<32>,
        mode: u32,
        usdc: Address,
        xlm: Address,
        founders: Vec<Address>,
    ) {
        if !members_ok(&founders) {
            fail(&env, Error::BadFounders);
        }
        if mode > mode::MIXED || usdc == xlm || vault == authority {
            fail(&env, Error::BadParams);
        }
        let cfg = Config {
            group_id,
            vault,
            authority,
            mode,
            usdc,
            xlm,
            founders,
            vault_hash,
            authority_hash,
        };
        env.storage().instance().set(&Key::Config, &cfg);
    }

    pub fn propose(env: Env, proposer: Address, params: Params) -> BytesN<32> {
        proposer.require_auth();
        let cfg = config(&env);
        if !current_members(&env).contains(&proposer) {
            fail(&env, Error::NotMember);
        }
        let last: u32 = get(&env, &Key::LastVersion).unwrap_or(0);
        if Some(params.version) != last.checked_add(1) {
            fail(&env, Error::BadVersion);
        }
        validate(&env, &cfg, &params);
        // Until terms are active the member set is the founders: one founder cannot leave another out.
        if load_active(&env).is_none() && params.members != cfg.founders {
            fail(&env, Error::BadParams);
        }
        let hash: BytesN<32> = env.crypto().sha256(&params.clone().to_xdr(&env)).into();
        let seq = get::<_, u32>(&env, &Key::ProposalSeq)
            .unwrap_or(0)
            .checked_add(1)
            .unwrap_or_else(|| fail(&env, Error::Overflow));
        let version = params.version;
        let approval_deadline = params.approval_deadline;
        let proposed_at = env.ledger().timestamp();
        put(&env, &Key::LastVersion, &version);
        put(&env, &Key::ProposalSeq, &seq);
        put(&env, &Key::HashSeq(hash.clone()), &seq);
        let proposal = Proposal {
            params,
            hash: hash.clone(),
            proposer: proposer.clone(),
            proposed_at,
        };
        put(&env, &Key::Proposal, &proposal);
        let (epoch, mandate) = stamp(&env);
        Propose {
            proposer,
            hash: hash.clone(),
            version,
            proposed_at,
            approval_deadline,
            epoch,
            mandate,
        }
        .publish(&env);
        hash
    }

    pub fn approve(env: Env, member: Address, hash: BytesN<32>) {
        member.require_auth();
        let cfg = config(&env);
        let proposal = open_proposal(&env, &hash);
        if !is_voter(&env, &cfg, &proposal.params, &member) {
            fail(&env, Error::NotVoter);
        }
        let seq: u32 = get(&env, &Key::ProposalSeq).unwrap_or(0);
        let key = Key::Approval(seq, member.clone());
        if get::<_, bool>(&env, &key).unwrap_or(false) {
            fail(&env, Error::AlreadyApproved);
        }
        put(&env, &key, &true);
        let (epoch, mandate) = stamp(&env);
        Approve {
            member,
            hash,
            epoch,
            mandate,
        }
        .publish(&env);
    }

    /// Anyone may call. Every proposed member and every active member who holds shares must have
    /// approved; a holder in neither list may be passed over after `OUTSIDE_HOLDER_WAIT`.
    pub fn activate(env: Env, hash: BytesN<32>) {
        let cfg = config(&env);
        let proposal = open_proposal(&env, &hash);
        let now = env.ledger().timestamp();
        if proposal.params.expires_at <= now {
            fail(&env, Error::DeadlinePassed);
        }
        require_wiring(&env, &cfg);
        let seq: u32 = get(&env, &Key::ProposalSeq).unwrap_or(0);
        let approved =
            |m: &Address| get::<_, bool>(&env, &Key::Approval(seq, m.clone())).unwrap_or(false);
        for m in proposal.params.members.iter() {
            if !approved(&m) {
                fail(&env, Error::MissingApproval);
            }
        }
        let previous = load_active(&env);
        let version = proposal.params.version;
        let active_members = match &previous {
            Some(a) => a.params.members.clone(),
            None => cfg.founders.clone(),
        };
        let holders = VaultClient::new(&env, &cfg.vault).holders();
        let mut outside_missing = false;
        for h in holders.iter() {
            if approved(&h) {
                continue;
            }
            if active_members.contains(&h) {
                fail(&env, Error::MissingApproval);
            }
            outside_missing = true;
        }
        if outside_missing && now < proposal.proposed_at.saturating_add(OUTSIDE_HOLDER_WAIT) {
            fail(&env, Error::HolderWait);
        }
        let epoch = previous
            .map(|p| p.epoch)
            .unwrap_or(0)
            .checked_add(1)
            .unwrap_or_else(|| fail(&env, Error::Overflow));
        let active = Active {
            params: proposal.params,
            hash: hash.clone(),
            epoch,
            paused: false,
            agent_revoked: false,
        };
        put(
            &env,
            &Key::Active,
            &Version {
                active,
                seq,
                since: now,
            },
        );
        env.storage().persistent().remove(&Key::Proposal);
        Activate {
            hash: hash.clone(),
            version,
            epoch,
            mandate: hash,
        }
        .publish(&env);
    }

    /// Before the first activation there is nothing to set; the open proposal still goes.
    pub fn pause(env: Env, member: Address) {
        let proposal_removed = stop(&env, &member);
        if let Some(mut v) = load_version(&env) {
            v.active.paused = true;
            put(&env, &Key::Active, &v);
        }
        let (epoch, mandate) = stamp(&env);
        Pause {
            member,
            proposal_removed,
            epoch,
            mandate,
        }
        .publish(&env);
    }

    pub fn revoke_agent(env: Env, member: Address) {
        let proposal_removed = stop(&env, &member);
        if let Some(mut v) = load_version(&env) {
            v.active.agent_revoked = true;
            v.active.epoch = v
                .active
                .epoch
                .checked_add(1)
                .unwrap_or_else(|| fail(&env, Error::Overflow));
            put(&env, &Key::Active, &v);
        }
        let (epoch, mandate) = stamp(&env);
        RevokeAgent {
            member,
            proposal_removed,
            epoch,
            mandate,
        }
        .publish(&env);
    }

    pub fn active(env: Env) -> Option<Active> {
        load_active(&env)
    }

    pub fn proposal(env: Env) -> Option<Proposal> {
        get(&env, &Key::Proposal)
    }

    pub fn approved(env: Env, hash: BytesN<32>, member: Address) -> bool {
        match get::<_, u32>(&env, &Key::HashSeq(hash)) {
            Some(seq) => get(&env, &Key::Approval(seq, member)).unwrap_or(false),
            None => false,
        }
    }

    /// True when every one of `holders` signed the active version. The vault calls this: it reads this
    /// contract's storage only and never calls the vault.
    pub fn all_approved(env: Env, holders: Vec<Address>) -> bool {
        match load_version(&env) {
            Some(v) => holders
                .iter()
                .all(|h| get::<_, bool>(&env, &Key::Approval(v.seq, h)).unwrap_or(false)),
            None => holders.is_empty(),
        }
    }

    /// As `all_approved`, never calls the vault.
    pub fn consent(env: Env, holder: Address) -> Consent {
        let v = load_version(&env).unwrap_or_else(|| fail(&env, Error::NoActive));
        let now = env.ledger().timestamp();
        let pending = get::<_, Proposal>(&env, &Key::Proposal).is_some_and(|p| {
            now < p.params.approval_deadline && p.params.members.contains(&holder)
        });
        Consent {
            member: v.active.params.members.contains(&holder),
            pending,
            approved: get(&env, &Key::Approval(v.seq, holder)).unwrap_or(false),
            active_since: v.since,
        }
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    /// Anyone may call: extends the instance, the code and the live entries.
    pub fn keep_alive(env: Env) {
        extend_instance(&env);
        extend(&env, &Key::LastVersion);
        extend(&env, &Key::ProposalSeq);
        extend(&env, &Key::Proposal);
        extend(&env, &Key::Active);
        if let Some(v) = load_version(&env) {
            extend(&env, &Key::HashSeq(v.active.hash.clone()));
            for m in v.active.params.members.iter() {
                extend(&env, &Key::Approval(v.seq, m));
            }
            // Holders outside the members: their missing or present signature gates expenses.
            for h in VaultClient::new(&env, &config(&env).vault).holders().iter() {
                extend(&env, &Key::Approval(v.seq, h));
            }
        }
    }
}
