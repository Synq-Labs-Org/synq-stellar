#![no_std]
//! Holds the group's asset and pool positions and keeps non-transferable member shares.
//! No admin, owner, upgrade or sweep function, and no function that takes an arbitrary recipient,
//! contract, function name or token.

pub mod blend;
pub mod in_kind;
pub mod venue;

use blend::{PoolPosition, Request};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, Executable, Vec,
};
use sync_common::{
    action, bump_instance, get, mul_div_ceil, mul_div_floor, put, ActiveMandate, AuthorityClient,
    Intent, MandateClient, NavQuote, Ticket, Valuation, BPS, MAX_VAULT_POOLS,
};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 301,
    NotMember = 302,
    NoMandate = 303,
    Paused = 304,
    Expired = 305,
    HashMismatch = 306,
    KeyUsed = 307,
    DeadlinePassed = 308,
    StaleQuote = 309,
    LiabilityMismatch = 310,
    BadAmount = 311,
    MinShares = 312,
    Insolvent = 313,
    TransferMismatch = 314,
    UnpricedPosition = 315,
    Overflow = 316,
    IntentExists = 317,
    NoIntent = 318,
    IntentMismatch = 319,
    IntentUsed = 320,
    InsufficientShares = 321,
    NoRequest = 322,
    NotOwner = 323,
    MinOut = 324,
    InsufficientLiquidity = 325,
    NothingToPay = 326,
    NothingToUnwind = 327,
    UnknownPool = 328,
    PoolCodeMismatch = 329,
    BadAsset = 330,
    BadAction = 331,
    MinEffect = 332,
    LiquidReserve = 333,
    Exposure = 334,
    BorrowDenied = 335,
    MaxDebt = 336,
    Health = 337,
    BadPrice = 338,
    TooManyPools = 339,
    DeadlineTooFar = 340,
    AgentRevoked = 341,
    /// The rule's contract does not behave as a venue (also `ENTER` on a Blend pool).
    BadVenue = 350,
    ReceiptConflict = 351,
    VenueValue = 352,
    /// A venue trade was further from `value` than `oracle_max_dev_bps` allows.
    Deviation = 353,
    /// `redeem_in_kind` must name every open venue receipt exactly once.
    BadReceiptList = 354,
    /// No exit in kind while the vault owes anything.
    HasDebt = 355,
}

/// The fewest shares a deposit may mint. Rounding down then costs a depositor less than 1/10000 (1 bp) of
/// the amount, however the share price was moved.
pub const MIN_MINT: i128 = 10_000;
/// Longest life of a redemption request, which bounds how long it can keep cash earmarked.
pub const MAX_REDEEM_SECS: u64 = 30 * 86_400;
/// How far a deposit quote's liabilities may be from the live debt (plus one atom of rounding).
pub const QUOTE_DEBT_TOLERANCE_BPS: i128 = 10;
/// What `unwind_for_exit` withdraws and holds above the claim, so that yield earned before
/// `execute_redeem` does not leave the request short.
pub const EXIT_BUFFER_BPS: i128 = 10;

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub mandate: Address,
    pub authority: Address,
    pub asset: Address,
    pub max_quote_age_ledgers: u32,
    pub min_first_deposit: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RedeemRequest {
    pub id: u64,
    pub member: Address,
    pub shares: i128,
    pub min_out: i128,
    pub deadline: u64,
    /// Idle cash held for this request alone, received by its `unwind_for_exit`.
    pub earmarked: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Idle,
    TotalShares,
    TotalLocked,
    NextRequest,
    Pools,
    Shares(Address),
    Locked(Address),
    Request(u64),
    Intent(BytesN<32>),
    IntentUsed(BytesN<32>),
    UsedDeposit(Address, BytesN<32>),
    /// Sum of `RedeemRequest::earmarked`. Never more than `Idle`.
    Earmarked,
}

#[contractevent]
pub struct Deposited {
    #[topic]
    pub member: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent]
pub struct IntentRegistered {
    #[topic]
    pub id: BytesN<32>,
    pub member: Address,
    pub receiver: Address,
}

#[contractevent]
pub struct RedeemRequested {
    #[topic]
    pub member: Address,
    pub id: u64,
    pub shares: i128,
}

#[contractevent]
pub struct RedeemCancelled {
    #[topic]
    pub member: Address,
    pub id: u64,
}

#[contractevent]
pub struct Redeemed {
    #[topic]
    pub member: Address,
    pub id: u64,
    pub shares: i128,
    pub payout: i128,
}

#[contractevent]
pub struct Unwound {
    #[topic]
    pub member: Address,
    pub pool: Address,
    pub received: i128,
}

#[contractevent]
pub struct IntentCancelled {
    #[topic]
    pub id: BytesN<32>,
    pub member: Address,
}

#[contractevent]
pub struct DebtRepaid {
    #[topic]
    pub member: Address,
    pub pool: Address,
    pub asset: Address,
    pub spent: i128,
    pub reduced: i128,
    pub from_wallet: bool,
}

#[contractevent]
pub struct LeftoverReturned {
    #[topic]
    pub member: Address,
    pub asset: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Executed {
    #[topic]
    pub agent: Address,
    pub pool: Address,
    pub action: u32,
    pub amount: i128,
    pub effect: i128,
    pub plan_hash: BytesN<32>,
    pub snapshot_hash: BytesN<32>,
}

fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

fn add(env: &Env, a: i128, b: i128) -> i128 {
    a.checked_add(b)
        .unwrap_or_else(|| fail(env, Error::Overflow))
}

fn sub(env: &Env, a: i128, b: i128) -> i128 {
    a.checked_sub(b)
        .unwrap_or_else(|| fail(env, Error::Overflow))
}

/// A stored balance that must never go negative.
fn sub_balance(env: &Env, a: i128, b: i128) -> i128 {
    let v = sub(env, a, b);
    if v < 0 {
        fail(env, Error::Overflow);
    }
    v
}

fn floor(env: &Env, a: i128, b: i128, d: i128) -> i128 {
    mul_div_floor(env, a, b, d).unwrap_or_else(|| fail(env, Error::Overflow))
}

fn config(env: &Env) -> Config {
    bump_instance(env);
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| fail(env, Error::NotInitialized))
}

/// An amount that is zero until first written. An archived entry is never observed as absent: the
/// transaction restores it automatically and reads the old value, or fails.
fn amount_of(env: &Env, key: Key) -> i128 {
    get(env, &key).unwrap_or(0)
}

fn pools(env: &Env) -> Vec<Address> {
    get(env, &Key::Pools).unwrap_or_else(|| Vec::new(env))
}

fn mandate(env: &Env, cfg: &Config) -> ActiveMandate {
    MandateClient::new(env, &cfg.mandate)
        .active()
        .unwrap_or_else(|| fail(env, Error::NoMandate))
}

/// Member of the active, unpaused, unexpired mandate whose hash is `hash`.
fn require_mandate_member(env: &Env, cfg: &Config, member: &Address, hash: &BytesN<32>) {
    let a = mandate(env, cfg);
    if a.paused {
        fail(env, Error::Paused);
    }
    if env.ledger().timestamp() >= a.params.expires_at {
        fail(env, Error::Expired);
    }
    if &a.hash != hash {
        fail(env, Error::HashMismatch);
    }
    if !a.params.members.contains(member) {
        fail(env, Error::NotMember);
    }
}

fn balance(env: &Env, asset: &Address) -> i128 {
    token::Client::new(env, asset).balance(&env.current_contract_address())
}

/// NAV = idle + pool positions - debt at live rates. Debt in any other asset makes it unpriced.
fn valuation(env: &Env, cfg: &Config) -> Valuation {
    valuation_and_venues(env, cfg).0
}

/// The valuation, and the part of it that venues' `value` answered.
fn valuation_and_venues(env: &Env, cfg: &Config) -> (Valuation, i128) {
    let idle = amount_of(env, Key::Idle);
    let total_shares = amount_of(env, Key::TotalShares);
    let mut positions = 0i128;
    let mut debt = 0i128;
    for pool in pools(env).iter() {
        let p = blend::position(env, &pool, &cfg.asset);
        if p.foreign_debt {
            fail(env, Error::UnpricedPosition);
        }
        positions = add(env, positions, add(env, p.supply, p.collateral));
        debt = add(env, debt, p.debt);
    }
    let venue_value = venue::total_value(env);
    positions = add(env, positions, venue_value);
    let nav = sub(env, add(env, idle, positions), debt).max(0);
    let locked = amount_of(env, Key::TotalLocked);
    let reserved_exits = if total_shares == 0 {
        0
    } else {
        floor(env, locked, nav, total_shares)
    };
    let v = Valuation {
        idle,
        positions,
        debt,
        nav,
        total_shares,
        reserved_exits,
        ledger: env.ledger().sequence(),
    };
    (v, venue_value)
}

/// The NAV new shares are priced against. A venue's `value` may trail what its receipts are really worth,
/// so a deposit counts them higher by the mandate's `oracle_max_dev_bps`: shares bought during a lag within
/// that bound are not cheap. Everything else uses the plain NAV.
fn mint_nav(env: &Env, cfg: &Config, v: &Valuation, venue_value: i128) -> i128 {
    if venue_value == 0 {
        return v.nav;
    }
    let dev = mandate(env, cfg).params.oracle_max_dev_bps;
    let margin = mul_div_ceil(env, venue_value, dev as i128, BPS)
        .unwrap_or_else(|| fail(env, Error::Overflow));
    add(env, v.nav, margin)
}

fn claim_of(env: &Env, v: &Valuation, shares: i128) -> i128 {
    if v.total_shares == 0 {
        0
    } else {
        floor(env, shares, v.nav, v.total_shares)
    }
}

/// Shares for `amount` at the mint NAV before the deposit, rounded down.
fn shares_for(
    env: &Env,
    cfg: &Config,
    (v, venue_value): &(Valuation, i128),
    amount: i128,
    min_shares: i128,
) -> i128 {
    let shares = if v.total_shares == 0 {
        // Debt left behind by departed members must not be inherited by the next first depositor.
        if v.debt != 0 {
            fail(env, Error::Insolvent);
        }
        if amount < cfg.min_first_deposit {
            fail(env, Error::BadAmount);
        }
        amount
    } else {
        if v.nav == 0 {
            fail(env, Error::Insolvent);
        }
        floor(
            env,
            amount,
            v.total_shares,
            mint_nav(env, cfg, v, *venue_value),
        )
    };
    if shares < MIN_MINT || shares < min_shares {
        fail(env, Error::MinShares);
    }
    shares
}

/// Pulls exactly `amount` from `from` and credits `member`.
fn take_and_mint(
    env: &Env,
    cfg: &Config,
    from: &Address,
    member: &Address,
    amount: i128,
    shares: i128,
) {
    let me = env.current_contract_address();
    let before = balance(env, &cfg.asset);
    token::Client::new(env, &cfg.asset).transfer(from, &me, &amount);
    if sub(env, balance(env, &cfg.asset), before) != amount {
        fail(env, Error::TransferMismatch);
    }
    put(
        env,
        &Key::Idle,
        &add(env, amount_of(env, Key::Idle), amount),
    );
    put(
        env,
        &Key::TotalShares,
        &add(env, amount_of(env, Key::TotalShares), shares),
    );
    let key = Key::Shares(member.clone());
    put(env, &key, &add(env, amount_of(env, key.clone()), shares));
    Deposited {
        member: member.clone(),
        amount,
        shares,
    }
    .publish(env);
}

fn load_request(env: &Env, id: u64) -> RedeemRequest {
    get(env, &Key::Request(id)).unwrap_or_else(|| fail(env, Error::NoRequest))
}

fn unlock(env: &Env, member: &Address, shares: i128) {
    let key = Key::Locked(member.clone());
    put(
        env,
        &key,
        &sub_balance(env, amount_of(env, key.clone()), shares),
    );
    put(
        env,
        &Key::TotalLocked,
        &sub_balance(env, amount_of(env, Key::TotalLocked), shares),
    );
}

/// The claim plus its exit buffer, rounded up.
fn buffered(env: &Env, claim: i128) -> i128 {
    let buffer = mul_div_ceil(env, claim, EXIT_BUFFER_BPS, BPS)
        .unwrap_or_else(|| fail(env, Error::Overflow));
    add(env, claim, buffer)
}

/// Releases up to `amount` of the request's earmark. The caller stores or removes the request.
fn release(env: &Env, r: &mut RedeemRequest, amount: i128) {
    let amount = amount.min(r.earmarked);
    if amount <= 0 {
        return;
    }
    r.earmarked -= amount;
    let total = amount_of(env, Key::Earmarked);
    put(env, &Key::Earmarked, &sub_balance(env, total, amount));
}

/// Borrowed tokens can outlast their debt: interest paid from a wallet, a repayment made before the
/// vault's own tokens were used, a donation. Once the vault owes none of the mandate's debt asset anywhere,
/// the sole founder, who alone has ever held shares of a vault that may borrow, takes `amount` of it back.
/// Returns false, moving nothing, when that does not apply.
fn return_leftover(
    env: &Env,
    cfg: &Config,
    member: &Address,
    asset: &Address,
    amount: i128,
) -> bool {
    let p = mandate(env, cfg).params;
    let sole = p.members.len() == 1 && p.members.contains(member);
    if !sole
        || p.debt.0.is_none_or(|d| d.asset != *asset)
        || venue::is_receipt(env, asset)
        || pools(env)
            .iter()
            .any(|pool| blend::debt_of(env, &pool, asset) != 0)
    {
        return false;
    }
    if amount > balance(env, asset) {
        fail(env, Error::InsufficientLiquidity);
    }
    token::Client::new(env, asset).transfer(&env.current_contract_address(), member, &amount);
    LeftoverReturned {
        member: member.clone(),
        asset: asset.clone(),
        amount,
    }
    .publish(env);
    true
}

/// Holds `amount` of idle cash for this request alone, and stores the request.
fn earmark(env: &Env, r: &mut RedeemRequest, amount: i128) {
    r.earmarked = add(env, r.earmarked, amount);
    let total = amount_of(env, Key::Earmarked);
    put(env, &Key::Earmarked, &add(env, total, amount));
    put(env, &Key::Request(r.id), r);
}

/// Idle cash that no request other than the one earmarking `own` has a hold on.
fn unearmarked(env: &Env, idle: i128, own: i128) -> i128 {
    sub(env, idle, sub(env, amount_of(env, Key::Earmarked), own))
}

/// Records whether the vault still has a position in `pool`.
fn track(env: &Env, pool: &Address, empty: bool) {
    let mut list = pools(env);
    match (list.first_index_of(pool), empty) {
        (Some(i), true) => {
            list.remove(i);
        }
        (None, false) => {
            if list.len() + venue::count(env) >= MAX_VAULT_POOLS {
                fail(env, Error::TooManyPools);
            }
            list.push_back(pool.clone());
        }
        _ => return,
    }
    put(env, &Key::Pools, &list);
}

/// After collateral leaves a pool where the vault still owes, keep the mandate's health floor. Without a
/// debt rule the floor is 1.0.
fn require_health_after_withdraw(env: &Env, a: &ActiveMandate, pool: &Address) {
    let floor_bps = a
        .params
        .debt
        .0
        .as_ref()
        .map(|d| d.min_health_bps as i128)
        .unwrap_or(BPS);
    let max_age = a.params.debt.0.as_ref().map(|_| a.params.oracle_max_age);
    if let Some(h) = blend::health_bps(env, pool, max_age) {
        if h < floor_bps {
            fail(env, Error::Health);
        }
    }
}

#[contract]
pub struct GroupVault;

#[contractimpl]
impl GroupVault {
    pub fn __constructor(
        env: Env,
        mandate: Address,
        authority: Address,
        asset: Address,
        max_quote_age_ledgers: u32,
        min_first_deposit: i128,
    ) {
        if min_first_deposit < MIN_MINT {
            fail(&env, Error::BadAmount);
        }
        let cfg = Config {
            mandate,
            authority,
            asset,
            max_quote_age_ledgers,
            min_first_deposit,
        };
        env.storage().instance().set(&Key::Config, &cfg);
        bump_instance(&env);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn deposit(
        env: Env,
        member: Address,
        amount: i128,
        min_shares: i128,
        key: BytesN<32>,
        mandate_hash: BytesN<32>,
        deadline: u64,
        quote: NavQuote,
    ) -> i128 {
        member.require_auth();
        let cfg = config(&env);
        if env.ledger().timestamp() > deadline {
            fail(&env, Error::DeadlinePassed);
        }
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        let used = Key::UsedDeposit(member.clone(), key);
        if get::<_, bool>(&env, &used).is_some() {
            fail(&env, Error::KeyUsed);
        }
        require_mandate_member(&env, &cfg, &member, &mandate_hash);
        let seq = env.ledger().sequence();
        if quote.ledger > seq || seq - quote.ledger > cfg.max_quote_age_ledgers {
            fail(&env, Error::StaleQuote);
        }
        let priced = valuation_and_venues(&env, &cfg);
        let v = &priced.0;
        // Another member's deposit must not invalidate a quote, so `quote.total_shares` is not compared:
        // `min_shares` is the price protection.
        let tolerance = floor(&env, v.debt, QUOTE_DEBT_TOLERANCE_BPS, BPS) + 1;
        if sub(&env, quote.liabilities, v.debt).unsigned_abs() > tolerance.unsigned_abs() {
            fail(&env, Error::LiabilityMismatch);
        }
        let shares = shares_for(&env, &cfg, &priced, amount, min_shares);
        put(&env, &used, &true);
        take_and_mint(&env, &cfg, &member, &member, amount, shares);
        shares
    }

    pub fn register_intent(env: Env, intent: Intent) {
        intent.member.require_auth();
        let cfg = config(&env);
        require_mandate_member(&env, &cfg, &intent.member, &intent.mandate_hash);
        if intent.max_amount <= 0 || intent.min_shares < MIN_MINT {
            fail(&env, Error::BadAmount);
        }
        if intent.expires_at <= env.ledger().timestamp() {
            fail(&env, Error::DeadlinePassed);
        }
        if intent.receiver == env.current_contract_address() {
            fail(&env, Error::IntentMismatch);
        }
        let key = Key::Intent(intent.id.clone());
        if get::<_, Intent>(&env, &key).is_some() {
            fail(&env, Error::IntentExists);
        }
        put(&env, &key, &intent);
        IntentRegistered {
            id: intent.id,
            member: intent.member,
            receiver: intent.receiver,
        }
        .publish(&env);
    }

    pub fn deposit_from(env: Env, receiver: Address, intent_id: BytesN<32>, amount: i128) -> i128 {
        receiver.require_auth();
        let cfg = config(&env);
        let intent: Intent = get(&env, &Key::Intent(intent_id.clone()))
            .unwrap_or_else(|| fail(&env, Error::NoIntent));
        if intent.receiver != receiver {
            fail(&env, Error::IntentMismatch);
        }
        let used = Key::IntentUsed(intent_id);
        if get::<_, bool>(&env, &used).is_some() {
            fail(&env, Error::IntentUsed);
        }
        if amount <= 0 || amount > intent.max_amount {
            fail(&env, Error::BadAmount);
        }
        if env.ledger().timestamp() >= intent.expires_at {
            fail(&env, Error::DeadlinePassed);
        }
        require_mandate_member(&env, &cfg, &intent.member, &intent.mandate_hash);
        let priced = valuation_and_venues(&env, &cfg);
        let shares = shares_for(&env, &cfg, &priced, amount, intent.min_shares);
        put(&env, &used, &true);
        take_and_mint(&env, &cfg, &receiver, &intent.member, amount, shares);
        shares
    }

    /// The member gives up an unused intent; the receiver can then return the funds.
    pub fn cancel_intent(env: Env, member: Address, id: BytesN<32>) {
        member.require_auth();
        bump_instance(&env);
        let intent: Intent =
            get(&env, &Key::Intent(id.clone())).unwrap_or_else(|| fail(&env, Error::NoIntent));
        if intent.member != member {
            fail(&env, Error::NotOwner);
        }
        let used = Key::IntentUsed(id.clone());
        if get::<_, bool>(&env, &used).is_some() {
            fail(&env, Error::IntentUsed);
        }
        put(&env, &used, &true);
        IntentCancelled { id, member }.publish(&env);
    }

    pub fn request_redeem(
        env: Env,
        member: Address,
        shares: i128,
        min_out: i128,
        deadline: u64,
    ) -> u64 {
        member.require_auth();
        bump_instance(&env);
        if shares <= 0 || min_out < 0 {
            fail(&env, Error::BadAmount);
        }
        if deadline < env.ledger().timestamp() {
            fail(&env, Error::DeadlinePassed);
        }
        if deadline - env.ledger().timestamp() > MAX_REDEEM_SECS {
            fail(&env, Error::DeadlineTooFar);
        }
        let locked_key = Key::Locked(member.clone());
        let locked = amount_of(&env, locked_key.clone());
        let free = sub(&env, amount_of(&env, Key::Shares(member.clone())), locked);
        if shares > free {
            fail(&env, Error::InsufficientShares);
        }
        let id: u64 = get(&env, &Key::NextRequest).unwrap_or(1u64);
        let next = id
            .checked_add(1)
            .unwrap_or_else(|| fail(&env, Error::Overflow));
        put(&env, &Key::NextRequest, &next);
        put(&env, &locked_key, &add(&env, locked, shares));
        put(
            &env,
            &Key::TotalLocked,
            &add(&env, amount_of(&env, Key::TotalLocked), shares),
        );
        put(
            &env,
            &Key::Request(id),
            &RedeemRequest {
                id,
                member: member.clone(),
                shares,
                min_out,
                deadline,
                earmarked: 0,
            },
        );
        RedeemRequested { member, id, shares }.publish(&env);
        id
    }

    /// Needs the member's signature while the request is live. Anyone may cancel an expired one: it
    /// only unlocks the member's shares and releases the earmark.
    pub fn cancel_redeem(env: Env, member: Address, id: u64) {
        bump_instance(&env);
        let mut r = load_request(&env, id);
        if r.member != member {
            fail(&env, Error::NotOwner);
        }
        if env.ledger().timestamp() <= r.deadline {
            member.require_auth();
        }
        let earmarked = r.earmarked;
        release(&env, &mut r, earmarked);
        unlock(&env, &member, r.shares);
        env.storage().persistent().remove(&Key::Request(id));
        RedeemCancelled { member, id }.publish(&env);
    }

    /// Permissionless. Pays only the stored member.
    pub fn execute_redeem(env: Env, id: u64) -> i128 {
        let cfg = config(&env);
        let mut r = load_request(&env, id);
        if env.ledger().timestamp() > r.deadline {
            fail(&env, Error::DeadlinePassed);
        }
        let v = valuation(&env, &cfg);
        let payout = claim_of(&env, &v, r.shares);
        if payout <= 0 {
            fail(&env, Error::NothingToPay);
        }
        if payout < r.min_out {
            fail(&env, Error::MinOut);
        }
        // Free cash plus this request's own earmark, never another's.
        if payout > unearmarked(&env, v.idle, r.earmarked) {
            fail(&env, Error::InsufficientLiquidity);
        }
        let earmarked = r.earmarked;
        release(&env, &mut r, earmarked);
        unlock(&env, &r.member, r.shares);
        let key = Key::Shares(r.member.clone());
        put(
            &env,
            &key,
            &sub_balance(&env, amount_of(&env, key.clone()), r.shares),
        );
        put(
            &env,
            &Key::TotalShares,
            &sub_balance(&env, v.total_shares, r.shares),
        );
        put(&env, &Key::Idle, &sub_balance(&env, v.idle, payout));
        env.storage().persistent().remove(&Key::Request(id));
        let before = balance(&env, &cfg.asset);
        token::Client::new(&env, &cfg.asset).transfer(
            &env.current_contract_address(),
            &r.member,
            &payout,
        );
        if sub(&env, before, balance(&env, &cfg.asset)) != payout {
            fail(&env, Error::TransferMismatch);
        }
        Redeemed {
            member: r.member,
            id,
            shares: r.shares,
            payout,
        }
        .publish(&env);
        payout
    }

    /// Permissionless. Frees the part of a request's earmark above its current claim and exit buffer
    /// (after a loss) for others. Returns the amount freed.
    pub fn release_excess(env: Env, id: u64) -> i128 {
        let cfg = config(&env);
        let mut r = load_request(&env, id);
        let v = valuation(&env, &cfg);
        let keep = buffered(&env, claim_of(&env, &v, r.shares));
        let excess = sub(&env, r.earmarked, keep).max(0);
        if excess > 0 {
            release(&env, &mut r, excess);
            put(&env, &Key::Request(id), &r);
        }
        excess
    }

    /// Withdraws from `pool` into the vault at most what the request lacks, plus the exit buffer. Needs
    /// no agent and works while the mandate is paused, expired or the agent revoked.
    pub fn unwind_for_exit(env: Env, member: Address, id: u64, pool: Address) -> i128 {
        member.require_auth();
        let cfg = config(&env);
        let mut r = load_request(&env, id);
        if r.member != member {
            fail(&env, Error::NotOwner);
        }
        if env.ledger().timestamp() > r.deadline {
            fail(&env, Error::DeadlinePassed);
        }
        let is_venue = venue::position(&env, &pool).is_some();
        if !is_venue && !pools(&env).contains(&pool) {
            fail(&env, Error::UnknownPool);
        }
        let v = valuation(&env, &cfg);
        let claim = claim_of(&env, &v, r.shares);
        let available = unearmarked(&env, v.idle, r.earmarked);
        // The claim decides whether anything is lacking; the buffer only sizes the withdrawal.
        let lack = sub(&env, claim, available);
        if lack <= 0 {
            fail(&env, Error::NothingToUnwind);
        }
        if is_venue {
            let want = sub(&env, buffered(&env, claim), available);
            let received = venue::unwind(&env, &cfg, member, pool, v.idle, want);
            // Sold with room for slippage: what came back above `want` stays free cash.
            earmark(&env, &mut r, received.min(want));
            return received;
        }
        let p = blend::position(&env, &pool, &cfg.asset);
        // Non-collateral supply first: it has no effect on health. Both are capped at what the pool can
        // pay, so an illiquid pool still allows a partial exit.
        let want = sub(&env, buffered(&env, claim), available);
        let (from_supply, mut from_collateral) =
            blend::exit_amounts(&env, &pool, &cfg.asset, want, p.supply, p.collateral);
        // Where the position backs debt the buffer comes from plain supply only, so it can never fail a
        // health check that the exact amount would pass.
        if p.has_debt {
            from_collateral = from_collateral.min(sub(&env, lack, from_supply).max(0));
        }
        let amount = add(&env, from_supply, from_collateral);
        if amount <= 0 {
            fail(&env, Error::InsufficientLiquidity);
        }
        let mut requests: Vec<Request> = Vec::new(&env);
        if from_supply > 0 {
            requests.push_back(Request {
                request_type: blend::REQUEST_WITHDRAW,
                address: cfg.asset.clone(),
                amount: from_supply,
            });
        }
        if from_collateral > 0 {
            requests.push_back(Request {
                request_type: blend::REQUEST_WITHDRAW_COLLATERAL,
                address: cfg.asset.clone(),
                amount: from_collateral,
            });
        }
        let before = balance(&env, &cfg.asset);
        blend::submit(&env, &pool, requests, None);
        let received = sub(&env, balance(&env, &cfg.asset), before);
        if received <= 0 || received > amount {
            fail(&env, Error::TransferMismatch);
        }
        put(&env, &Key::Idle, &add(&env, v.idle, received));
        if from_collateral > 0 {
            require_health_after_withdraw(&env, &mandate(&env, &cfg), &pool);
        }
        track(&env, &pool, blend::position(&env, &pool, &cfg.asset).empty);
        // What was withdrawn for this request is held for it.
        earmark(&env, &mut r, received);
        Unwound {
            member,
            pool,
            received,
        }
        .publish(&env);
        received
    }

    /// A member repays the vault's debt, also while the mandate is paused or expired or the agent
    /// revoked. With `from_wallet` the member pays `amount` of `asset`; otherwise tracked, unearmarked
    /// base cash pays. Any surplus goes back to where it came from. Returns the debt reduced.
    pub fn repay_debt(
        env: Env,
        member: Address,
        pool: Address,
        asset: Address,
        amount: i128,
        from_wallet: bool,
    ) -> i128 {
        member.require_auth();
        let cfg = config(&env);
        // A removed member who still holds shares must be able to clear the way out.
        if !mandate(&env, &cfg).params.members.contains(&member)
            && amount_of(&env, Key::Shares(member.clone())) == 0
        {
            fail(&env, Error::NotMember);
        }
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        if !from_wallet
            && asset != cfg.asset
            && return_leftover(&env, &cfg, &member, &asset, amount)
        {
            return 0;
        }
        // Only a pool the vault already has a position in may receive token authority.
        if !pools(&env).contains(&pool) {
            fail(&env, Error::UnknownPool);
        }
        let debt_before = blend::debt_of(&env, &pool, &asset);
        if debt_before == 0 {
            fail(&env, Error::NothingToPay);
        }
        let idle = amount_of(&env, Key::Idle);
        let me = env.current_contract_address();
        if from_wallet {
            let before = balance(&env, &asset);
            token::Client::new(&env, &asset).transfer(&member, &me, &amount);
            if sub(&env, balance(&env, &asset), before) != amount {
                fail(&env, Error::TransferMismatch);
            }
        } else {
            // Base cash is limited to what is free. A borrowed second asset is not part of NAV, so the
            // vault's balance of it is the limit; a venue receipt is a position and is never spent.
            let limit = if asset == cfg.asset {
                unearmarked(&env, idle, 0)
            } else {
                if venue::is_receipt(&env, &asset) {
                    fail(&env, Error::BadAsset);
                }
                balance(&env, &asset)
            };
            if amount > limit {
                fail(&env, Error::InsufficientLiquidity);
            }
        }
        let before = balance(&env, &asset);
        let mut requests: Vec<Request> = Vec::new(&env);
        requests.push_back(Request {
            request_type: blend::REQUEST_REPAY,
            address: asset.clone(),
            amount,
        });
        blend::submit(&env, &pool, requests, Some((&asset, amount)));
        let spent = sub(&env, before, balance(&env, &asset));
        if spent <= 0 || spent > amount {
            fail(&env, Error::TransferMismatch);
        }
        let reduced = sub(&env, debt_before, blend::debt_of(&env, &pool, &asset));
        if reduced <= 0 {
            fail(&env, Error::MinEffect);
        }
        if !from_wallet && asset == cfg.asset {
            put(&env, &Key::Idle, &sub_balance(&env, idle, spent));
        } else if from_wallet && spent < amount {
            token::Client::new(&env, &asset).transfer(&me, &member, &(amount - spent));
        }
        track(&env, &pool, blend::position(&env, &pool, &cfg.asset).empty);
        DebtRepaid {
            member,
            pool,
            asset,
            spent,
            reduced,
            from_wallet,
        }
        .publish(&env);
        reduced
    }

    /// The only agent entry point. Returns the measured effect in atoms: position gained (supply),
    /// tokens received (withdraw, borrow) or debt reduced (repay).
    pub fn execute(env: Env, ticket: Ticket) -> i128 {
        ticket.agent.require_auth();
        let cfg = config(&env);
        AuthorityClient::new(&env, &cfg.authority).consume(&ticket);
        let a = mandate(&env, &cfg);
        // The vault checks its own mandate and does not rely on the authority's wiring.
        if a.paused {
            fail(&env, Error::Paused);
        }
        if env.ledger().timestamp() >= a.params.expires_at {
            fail(&env, Error::Expired);
        }
        if a.agent_revoked {
            fail(&env, Error::AgentRevoked);
        }
        if ticket.mandate_hash != a.hash || ticket.epoch != a.epoch {
            fail(&env, Error::HashMismatch);
        }
        let rule = a
            .rule(&ticket.pool)
            .unwrap_or_else(|| fail(&env, Error::UnknownPool));
        if ticket.pool.executable() != Some(Executable::Wasm(rule.wasm_hash.clone())) {
            fail(&env, Error::PoolCodeMismatch);
        }
        if ticket.amount <= 0 || ticket.min_effect < 0 {
            fail(&env, Error::BadAmount);
        }
        let act = ticket.action;
        if venue::is_venue_action(act) {
            let effect = venue::execute(&env, &cfg, &a, &rule, &ticket);
            Executed {
                agent: ticket.agent,
                pool: ticket.pool,
                action: act,
                amount: ticket.amount,
                effect,
                plan_hash: ticket.plan_hash,
                snapshot_hash: ticket.snapshot_hash,
            }
            .publish(&env);
            return effect;
        }
        let is_debt = act == action::BORROW || act == action::REPAY;
        let debt_rule = if is_debt {
            let d = a
                .params
                .debt
                .0
                .clone()
                .unwrap_or_else(|| fail(&env, Error::BorrowDenied));
            if ticket.asset != d.asset {
                fail(&env, Error::BadAsset);
            }
            Some(d)
        } else {
            if ticket.asset != cfg.asset {
                fail(&env, Error::BadAsset);
            }
            None
        };
        let is_base = ticket.asset == cfg.asset;
        // Repaying in another asset spends the vault's balance of it, which may be tracked receipts.
        if act == action::REPAY && !is_base && venue::is_receipt(&env, &ticket.asset) {
            fail(&env, Error::BadAsset);
        }
        let idle = amount_of(&env, Key::Idle);
        let supplying = act == action::SUPPLY || act == action::SUPPLY_COLLATERAL;
        // Tracked cash only: unsolicited base-asset transfers are never spent. Cash earmarked for exits
        // is not the agent's to spend, but other pending claims do not block a repayment.
        if (supplying || (act == action::REPAY && is_base))
            && ticket.amount > unearmarked(&env, idle, 0)
        {
            fail(&env, Error::InsufficientLiquidity);
        }

        let pos_before = blend::position(&env, &ticket.pool, &cfg.asset);
        let debt_before = if act == action::REPAY {
            blend::debt_of(&env, &ticket.pool, &ticket.asset)
        } else {
            0
        };
        let before = balance(&env, &ticket.asset);
        let mut requests: Vec<Request> = Vec::new(&env);
        requests.push_back(Request {
            request_type: blend::request_type(&env, act),
            address: ticket.asset.clone(),
            amount: ticket.amount,
        });
        let pay = if supplying || act == action::REPAY {
            Some((&ticket.asset, ticket.amount))
        } else {
            None
        };
        blend::submit(&env, &ticket.pool, requests, pay);
        let after = balance(&env, &ticket.asset);
        let pos_after = blend::position(&env, &ticket.pool, &cfg.asset);
        track(&env, &ticket.pool, pos_after.empty);

        let effect = match act {
            action::SUPPLY | action::SUPPLY_COLLATERAL => {
                if sub(&env, before, after) != ticket.amount {
                    fail(&env, Error::TransferMismatch);
                }
                put(&env, &Key::Idle, &sub_balance(&env, idle, ticket.amount));
                let gained = gain(&env, &pos_before, &pos_after, act == action::SUPPLY);
                if gained <= 0 || gained < ticket.min_effect {
                    fail(&env, Error::MinEffect);
                }
                let v = valuation(&env, &cfg);
                let liquid = mul_div_ceil(&env, v.nav, a.params.min_liquid_bps as i128, BPS)
                    .unwrap_or_else(|| fail(&env, Error::Overflow));
                if v.idle < add(&env, liquid, v.reserved_exits) {
                    fail(&env, Error::LiquidReserve);
                }
                let exposure = add(&env, pos_after.supply, pos_after.collateral);
                if exposure > floor(&env, v.nav, rule.max_exposure_bps as i128, BPS) {
                    fail(&env, Error::Exposure);
                }
                gained
            }
            action::WITHDRAW | action::WITHDRAW_COLLATERAL => {
                let received = sub(&env, after, before);
                if received <= 0 || received > ticket.amount {
                    fail(&env, Error::TransferMismatch);
                }
                if received < ticket.min_effect {
                    fail(&env, Error::MinEffect);
                }
                if gain(&env, &pos_before, &pos_after, act == action::WITHDRAW) >= 0 {
                    fail(&env, Error::MinEffect);
                }
                put(&env, &Key::Idle, &add(&env, idle, received));
                if act == action::WITHDRAW_COLLATERAL {
                    require_health_after_withdraw(&env, &a, &ticket.pool);
                }
                received
            }
            action::BORROW => {
                let rule = debt_rule.unwrap_or_else(|| fail(&env, Error::BorrowDenied));
                let received = sub(&env, after, before);
                if received != ticket.amount {
                    fail(&env, Error::TransferMismatch);
                }
                if received < ticket.min_effect {
                    fail(&env, Error::MinEffect);
                }
                if is_base {
                    put(&env, &Key::Idle, &add(&env, idle, received));
                }
                let mut total = 0i128;
                for pool in pools(&env).iter() {
                    total = add(&env, total, blend::debt_of(&env, &pool, &rule.asset));
                }
                if total > rule.max_debt {
                    fail(&env, Error::MaxDebt);
                }
                let health = blend::health_bps(&env, &ticket.pool, Some(a.params.oracle_max_age))
                    .unwrap_or_else(|| fail(&env, Error::Health));
                if health < rule.min_health_bps as i128 {
                    fail(&env, Error::Health);
                }
                received
            }
            _ => {
                let spent = sub(&env, before, after);
                if spent <= 0 || spent > ticket.amount {
                    fail(&env, Error::TransferMismatch);
                }
                let reduced = sub(
                    &env,
                    debt_before,
                    blend::debt_of(&env, &ticket.pool, &ticket.asset),
                );
                if reduced <= 0 || reduced < ticket.min_effect {
                    fail(&env, Error::MinEffect);
                }
                if is_base {
                    put(&env, &Key::Idle, &sub_balance(&env, idle, spent));
                }
                reduced
            }
        };
        Executed {
            agent: ticket.agent,
            pool: ticket.pool,
            action: act,
            amount: ticket.amount,
            effect,
            plan_hash: ticket.plan_hash,
            snapshot_hash: ticket.snapshot_hash,
        }
        .publish(&env);
        effect
    }

    pub fn valuation(env: Env) -> Valuation {
        let cfg = config(&env);
        valuation(&env, &cfg)
    }

    /// The shares a deposit of `amount` would mint now, by the same function `deposit` and `deposit_from`
    /// use. Fails as they would on the amount or the vault's state; checks no member, mandate or quote.
    pub fn preview_deposit(env: Env, amount: i128) -> i128 {
        let cfg = config(&env);
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        let priced = valuation_and_venues(&env, &cfg);
        shares_for(&env, &cfg, &priced, amount, 0)
    }

    /// The wiring fixed at deployment.
    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn shares(env: Env, member: Address) -> i128 {
        bump_instance(&env);
        amount_of(&env, Key::Shares(member))
    }

    pub fn locked(env: Env, member: Address) -> i128 {
        bump_instance(&env);
        amount_of(&env, Key::Locked(member))
    }

    pub fn request(env: Env, id: u64) -> Option<RedeemRequest> {
        bump_instance(&env);
        get(&env, &Key::Request(id))
    }

    pub fn intent(env: Env, id: BytesN<32>) -> Option<Intent> {
        bump_instance(&env);
        get(&env, &Key::Intent(id))
    }

    /// True while `deposit_from` could still consume the intent: unused, unexpired, and its mandate is
    /// the active, open one with the member still in it.
    pub fn intent_live(env: Env, id: BytesN<32>) -> bool {
        let cfg = config(&env);
        let Some(i) = get::<_, Intent>(&env, &Key::Intent(id.clone())) else {
            return false;
        };
        if get::<_, bool>(&env, &Key::IntentUsed(id)).is_some()
            || env.ledger().timestamp() >= i.expires_at
        {
            return false;
        }
        match MandateClient::new(&env, &cfg.mandate).active() {
            Some(a) => {
                a.is_open(&env) && a.hash == i.mandate_hash && a.params.members.contains(&i.member)
            }
            None => false,
        }
    }

    /// Burns `shares` for a pro rata slice of the vault: unearmarked cash and Blend positions in the base
    /// asset, venue positions as their receipt tokens. `min_base` and each `receipts` amount are minima;
    /// `forfeit` names receipts the member gives up. Calls no venue and needs no price, agent or live
    /// mandate. See `in_kind.rs`.
    pub fn redeem_in_kind(
        env: Env,
        member: Address,
        shares: i128,
        min_base: i128,
        receipts: Vec<in_kind::ReceiptAmount>,
        forfeit: Vec<Address>,
    ) -> in_kind::InKind {
        member.require_auth();
        bump_instance(&env);
        in_kind::redeem(&env, member, shares, min_base, receipts, forfeit)
    }

    /// Tracked receipts in `venue`; `None` without a position.
    pub fn venue_position(env: Env, venue: Address) -> Option<venue::VenuePosition> {
        bump_instance(&env);
        venue::position(&env, &venue)
    }

    pub fn position(env: Env, pool: Address) -> PoolPosition {
        let cfg = config(&env);
        blend::position(&env, &pool, &cfg.asset)
    }
}

/// Change in the value of one side (supply or collateral) of a position.
fn gain(env: &Env, before: &PoolPosition, after: &PoolPosition, plain_supply: bool) -> i128 {
    if plain_supply {
        sub(env, after.supply, before.supply)
    } else {
        sub(env, after.collateral, before.collateral)
    }
}
