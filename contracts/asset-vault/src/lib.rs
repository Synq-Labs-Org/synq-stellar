#![no_std]
//! A group's USDC, XLM or both, with non-transferable shares (`docs/ASSET_VAULT.md`). No admin, owner,
//! upgrade or sweep function, and no function that takes an arbitrary recipient, contract, function
//! name or token. No exit reads a price, the mandate, the authority or the agent.
//!
//! No call but `keep_alive` extends the instance or code.

mod blend;
pub mod errors;
pub mod price;

use asset_common::*;
use errors::{Error, IntentError, PayoutError};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, panic_with_error, token, vec, xdr::ToXdr,
    Address, Bytes, BytesN, Env, Executable, Vec,
};
use sync_common::{mul_div_ceil, mul_div_floor, Intent, Ticket};

pub use price::Band;

/// The fewest shares a deposit may mint.
pub const MIN_MINT: i128 = 10_000;
pub const MAX_REDEEM_SECS: u64 = 30 * 86_400;
/// How long after the active terms began a holder outside them may be paid out.
pub const FORMER_PAYOUT_WAIT: u64 = 7 * 86_400;
pub const EXIT_BUFFER_BPS: i128 = 10;
pub const MAX_PRICED_ENTRIES: u32 = 16;
pub const MAX_PRICED_PER_MEMBER: u32 = 2;
/// USDC atoms, the entering asset at the top of the band.
pub const MIN_PRICED_VALUE: i128 = 100_000_000;
const PPM: i128 = 1_000_000;
const ASSETS: [u32; 2] = [USDC, XLM];

/// SHA-256 of "Test SDF Network ; September 2015".
const TESTNET: [u8; 32] = [
    0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd, 0x44,
    0xb3, 0x3f, 0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec, 0xd4, 0x72,
];

/// One position: a pool and one of its assets.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolKey {
    pub pool: Address,
    pub asset: u32,
}

/// An exit leg a member gives up by name.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Leg {
    /// All cash of an asset.
    Free(u32),
    /// The cash held for queued exits: a share of only the rest.
    Reserved(u32),
    Pool(Address, u32),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Book {
    /// Money the vault moved itself. A donation is never counted.
    pub free: Vec<i128>,
    /// Sum of the live earmarks. Part of `free`.
    pub earmarked: Vec<i128>,
    pub earmark_epoch: Vec<u32>,
    pub total_shares: i128,
    pub locked: i128,
    pub priced_life_ppm: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub shares: i128,
    pub min_usdc: i128,
    pub min_xlm: i128,
    pub deadline: u64,
    pub earmark: Vec<i128>,
    pub epoch: Vec<u32>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PricedEntry {
    pub at: u64,
    pub member: Address,
    pub value: i128,
    pub ppm: u64,
}

/// What `deposit` would mint now. The price fields are zero on a price-free deposit.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Quote {
    pub shares: i128,
    pub priced: bool,
    pub value: i128,
    pub held: i128,
    pub lo_num: i128,
    pub lo_den: i128,
    pub hi_num: i128,
    pub hi_den: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PricedRoom {
    pub group_ppm: u64,
    pub group_value: i128,
    pub group_entries: u32,
    pub member_ppm: u64,
    pub member_value: i128,
    pub member_entries: u32,
    pub life_ppm: u64,
    /// When the oldest entry of the period was made; 0 without one.
    pub oldest_at: u64,
}

/// Expenses of one asset in the window that started at `start`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    pub start: u64,
    pub used: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Book,
    Pools,
    Holders,
    Shares(Address),
    Locked(Address),
    Request(Address, BytesN<32>),
    Priced,
    UsedOp(Address, BytesN<32>),
    Intent(BytesN<32>),
    IntentUsed(BytesN<32>),
    IntentMin(BytesN<32>),
    ExpenseWindow(u32),
}

// One event per state change, named as the function. `epoch` and `mandate` are the active terms', zero in
// the calls that read no mandate.

#[contractevent]
pub struct Deposit {
    #[topic]
    pub member: Address,
    pub payer: Address,
    pub asset: u32,
    pub amount: i128,
    pub shares: i128,
    pub priced: bool,
    pub value: i128,
    pub held: i128,
    pub lo_num: i128,
    pub lo_den: i128,
    pub hi_num: i128,
    pub hi_den: i128,
    pub op_id: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct DepositRatio {
    #[topic]
    pub member: Address,
    pub payer: Address,
    pub shares: i128,
    pub usdc: i128,
    pub xlm: i128,
    pub op_id: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct RedeemInKind {
    #[topic]
    pub member: Address,
    pub shares: i128,
    pub usdc: i128,
    pub xlm: i128,
    pub forfeit: Vec<Leg>,
    pub op_id: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct RequestRedeem {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub shares: i128,
    pub min_usdc: i128,
    pub min_xlm: i128,
    pub deadline: u64,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct UnwindForExit {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub pool: Address,
    pub asset: u32,
    pub received: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct ProcessRedemption {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub shares: i128,
    pub usdc: i128,
    pub xlm: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct ReleaseExcess {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub usdc: i128,
    pub xlm: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct CancelRedeem {
    #[topic]
    pub member: Address,
    pub caller: Address,
    pub id: BytesN<32>,
    pub shares: i128,
    pub usdc_released: i128,
    pub xlm_released: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct PayOutFormer {
    #[topic]
    pub member: Address,
    #[topic]
    pub holder: Address,
    pub shares: i128,
    pub usdc: i128,
    pub xlm: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct Execute {
    #[topic]
    pub agent: Address,
    pub lease: u64,
    pub action: u32,
    pub pool: Address,
    pub asset: u32,
    pub amount: i128,
    pub effect: i128,
    pub nonce: BytesN<32>,
    pub snapshot_hash: BytesN<32>,
    pub plan_hash: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct RegisterIntent {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub receiver: Address,
    pub max_amount: i128,
    pub min_amount: i128,
    pub min_shares: i128,
    pub expires_at: u64,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct DepositFrom {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub receiver: Address,
    pub amount: i128,
    pub shares: i128,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

#[contractevent]
pub struct CancelIntent {
    #[topic]
    pub member: Address,
    pub id: BytesN<32>,
    pub epoch: u32,
    pub mandate: BytesN<32>,
}

pub(crate) fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

fn refuse_payout(env: &Env, e: PayoutError) -> ! {
    panic_with_error!(env, e)
}

fn reject(env: &Env, e: IntentError) -> ! {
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

fn floor(env: &Env, a: i128, b: i128, d: i128) -> i128 {
    mul_div_floor(env, a, b, d).unwrap_or_else(|| fail(env, Error::Overflow))
}

fn ceil(env: &Env, a: i128, b: i128, d: i128) -> i128 {
    mul_div_ceil(env, a, b, d).unwrap_or_else(|| fail(env, Error::Overflow))
}

fn config(env: &Env) -> VaultConfig {
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| fail(env, Error::NotInitialized))
}

fn token_of(cfg: &VaultConfig, asset: u32) -> Address {
    if asset == USDC {
        cfg.usdc.clone()
    } else {
        cfg.xlm.clone()
    }
}

fn balance(env: &Env, cfg: &VaultConfig, asset: u32) -> i128 {
    token::Client::new(env, &token_of(cfg, asset)).balance(&env.current_contract_address())
}

/// Takes exactly `amount` from a signer of this call.
fn pull(env: &Env, cfg: &VaultConfig, asset: u32, from: &Address, amount: i128) {
    let before = balance(env, cfg, asset);
    token::Client::new(env, &token_of(cfg, asset)).transfer(
        from,
        env.current_contract_address(),
        &amount,
    );
    if sub(env, balance(env, cfg, asset), before) != amount {
        fail(env, Error::TransferMismatch);
    }
}

fn pay(env: &Env, cfg: &VaultConfig, asset: u32, to: &Address, amount: i128) {
    if amount == 0 {
        return;
    }
    let before = balance(env, cfg, asset);
    token::Client::new(env, &token_of(cfg, asset)).transfer(
        &env.current_contract_address(),
        to,
        &amount,
    );
    if sub(env, before, balance(env, cfg, asset)) != amount {
        fail(env, Error::TransferMismatch);
    }
}

/// The book in memory, pairs by asset index.
#[derive(Clone)]
struct State {
    free: [i128; 2],
    earmarked: [i128; 2],
    epoch: [u32; 2],
    total: i128,
    locked: i128,
    life_ppm: u64,
}

fn load_state(env: &Env) -> State {
    match get::<_, Book>(env, &Key::Book) {
        Some(b) => State {
            free: [b.free.get_unchecked(0), b.free.get_unchecked(1)],
            earmarked: [b.earmarked.get_unchecked(0), b.earmarked.get_unchecked(1)],
            epoch: [
                b.earmark_epoch.get_unchecked(0),
                b.earmark_epoch.get_unchecked(1),
            ],
            total: b.total_shares,
            locked: b.locked,
            life_ppm: b.priced_life_ppm,
        },
        None => State {
            free: [0; 2],
            earmarked: [0; 2],
            epoch: [0; 2],
            total: 0,
            locked: 0,
            life_ppm: 0,
        },
    }
}

fn save_state(env: &Env, s: &State) {
    let book = Book {
        free: vec![env, s.free[0], s.free[1]],
        earmarked: vec![env, s.earmarked[0], s.earmarked[1]],
        earmark_epoch: vec![env, s.epoch[0], s.epoch[1]],
        total_shares: s.total,
        locked: s.locked,
        priced_life_ppm: s.life_ppm,
    };
    put(env, &Key::Book, &book);
}

/// Writes off what the token no longer holds; earmarks the cash no longer covers are void. Reads the two
/// balances and no pool.
fn synced(env: &Env, cfg: &VaultConfig) -> State {
    let mut s = load_state(env);
    for a in ASSETS {
        let i = a as usize;
        s.free[i] = s.free[i].min(balance(env, cfg, a).max(0));
        if s.earmarked[i] > s.free[i] {
            s.earmarked[i] = 0;
            s.epoch[i] += 1;
        }
    }
    s
}

/// Cash of an asset that no other request's earmark holds.
fn available(s: &State, asset: u32, own: i128) -> i128 {
    let i = asset as usize;
    (s.free[i] - (s.earmarked[i] - own)).max(0)
}

fn pools(env: &Env) -> Vec<PoolKey> {
    get(env, &Key::Pools).unwrap_or_else(|| Vec::new(env))
}

fn save_pools(env: &Env, list: &Vec<PoolKey>) {
    put(env, &Key::Pools, list);
}

fn close_pool(env: &Env, key: &PoolKey) {
    let mut list = pools(env);
    if let Some(i) = list.first_index_of(key) {
        list.remove(i);
        save_pools(env, &list);
    }
}

fn open_pool(env: &Env, key: &PoolKey) {
    let mut list = pools(env);
    if list.contains(key) {
        return;
    }
    let mut at = list.len();
    for (i, k) in list.iter().enumerate() {
        if (key.pool.clone(), key.asset) < (k.pool, k.asset) {
            at = i as u32;
            break;
        }
    }
    list.insert(at, key.clone());
    save_pools(env, &list);
}

/// Cash and positions of one asset, rounded down and up.
fn holdings(env: &Env, cfg: &VaultConfig, s: &State, asset: u32) -> (i128, i128) {
    let token = token_of(cfg, asset);
    let (mut down, mut up) = (s.free[asset as usize], s.free[asset as usize]);
    for k in pools(env).iter() {
        if k.asset == asset {
            let p = blend::position(env, &k.pool, &token);
            down = add(env, down, p.floor(env));
            up = add(env, up, p.ceil(env));
        }
    }
    (down, up)
}

/// What shares are priced on: worth nothing when it rounds down to nothing, so pool dust never makes an
/// asset count as held.
fn counted(h: (i128, i128)) -> i128 {
    if h.0 == 0 {
        0
    } else {
        h.1
    }
}

fn shares_of(env: &Env, member: &Address) -> i128 {
    get(env, &Key::Shares(member.clone())).unwrap_or(0)
}

fn locked_of(env: &Env, member: &Address) -> i128 {
    get(env, &Key::Locked(member.clone())).unwrap_or(0)
}

fn holders(env: &Env) -> Vec<Address> {
    get(env, &Key::Holders).unwrap_or_else(|| Vec::new(env))
}

fn set_shares(env: &Env, member: &Address, value: i128) {
    let key = Key::Shares(member.clone());
    let mut list = holders(env);
    if value == 0 {
        env.storage().persistent().remove(&key);
        if let Some(i) = list.first_index_of(member) {
            list.remove(i);
            put(env, &Key::Holders, &list);
        }
    } else {
        put(env, &key, &value);
        if !list.contains(member) {
            list.push_back(member.clone());
            put(env, &Key::Holders, &list);
        }
    }
}

fn set_locked(env: &Env, member: &Address, value: i128) {
    let key = Key::Locked(member.clone());
    if value == 0 {
        env.storage().persistent().remove(&key);
    } else {
        put(env, &key, &value);
    }
}

fn mint(env: &Env, s: &mut State, member: &Address, shares: i128) {
    s.total = add(env, s.total, shares);
    set_shares(env, member, add(env, shares_of(env, member), shares));
}

fn burn(env: &Env, s: &mut State, member: &Address, shares: i128) {
    s.total = sub(env, s.total, shares);
    set_shares(env, member, sub(env, shares_of(env, member), shares));
}

fn require_minted(env: &Env, shares: i128, min_shares: i128) {
    if shares < MIN_MINT || shares < min_shares {
        fail(env, Error::MinShares);
    }
}

fn use_op(env: &Env, member: &Address, op_id: &BytesN<32>) {
    let key = Key::UsedOp(member.clone(), op_id.clone());
    if get::<_, bool>(env, &key).is_some() {
        fail(env, Error::OpUsed);
    }
    put(env, &key, &true);
}

fn active_terms(env: &Env, cfg: &VaultConfig) -> Active {
    MandateClient::new(env, &cfg.mandate)
        .active()
        .unwrap_or_else(|| fail(env, Error::NoMandate))
}

/// The active, unpaused, unexpired terms whose hash is `hash`, with `member` in them.
fn require_terms(env: &Env, cfg: &VaultConfig, member: &Address, hash: &BytesN<32>) -> Active {
    let a = active_terms(env, cfg);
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
    a
}

fn require_room(env: &Env, member: &Address) {
    let list = holders(env);
    if !list.contains(member) && list.len() >= MAX_HOLDERS {
        fail(env, Error::TooManyHolders);
    }
}

/// `require_terms` and a holder place.
fn require_entry(env: &Env, cfg: &VaultConfig, member: &Address, hash: &BytesN<32>) -> Active {
    let a = require_terms(env, cfg, member, hash);
    require_room(env, member);
    a
}

/// The epoch and terms hash of a call that reads no mandate.
fn no_mandate(env: &Env) -> (u32, BytesN<32>) {
    (0, BytesN::from_array(env, &[0; 32]))
}

/// `deposit` without authorisation, caps and the money. `held_of` reads the holdings of both assets.
#[allow(clippy::too_many_arguments)]
fn quote(
    env: &Env,
    cfg: &VaultConfig,
    total: i128,
    held: [(i128, i128); 2],
    asset: u32,
    amount: i128,
    allow_priced: bool,
    terms: Option<&Active>,
) -> Quote {
    let mine = counted(held[asset as usize]);
    let other = counted(held[1 - asset as usize]);
    let mut q = Quote {
        shares: 0,
        priced: false,
        value: 0,
        held: mine,
        lo_num: 0,
        lo_den: 0,
        hi_num: 0,
        hi_den: 0,
    };
    if total == 0 {
        if mine != 0 || other != 0 {
            fail(env, Error::Unreconciled);
        }
        if amount < cfg.min_first.get_unchecked(asset) {
            fail(env, Error::BadAmount);
        }
        q.shares = amount;
        return q;
    }
    if other == 0 {
        if mine == 0 {
            fail(env, Error::Insolvent);
        }
        q.shares = floor(env, amount, total, mine);
        return q;
    }
    let loaded;
    let terms = match terms {
        Some(t) => t,
        None => {
            loaded = active_terms(env, cfg);
            &loaded
        }
    };
    let price_terms = match terms.params.price.get(0) {
        Some(t) if t.priced_deposit && cfg.allow_priced_deposit => t,
        _ => fail(env, Error::PricedDisabled),
    };
    if !allow_priced {
        fail(env, Error::PricedNotAllowed);
    }
    let oracle = cfg
        .oracle
        .get(0)
        .unwrap_or_else(|| fail(env, Error::PricedDisabled));
    let b = price::band(env, &oracle, &price_terms);
    let (usdc, xlm) = if asset == USDC {
        (mine, other)
    } else {
        (other, mine)
    };
    // What is held is valued at the top of the band, what comes in at the bottom.
    q.held = add(env, usdc, ceil(env, xlm, b.hi_num, b.hi_den));
    let (incoming, value) = if asset == USDC {
        (amount, amount)
    } else {
        (
            floor(env, amount, b.lo_num, b.lo_den),
            ceil(env, amount, b.hi_num, b.hi_den),
        )
    };
    q.shares = floor(env, incoming, total, q.held);
    q.priced = true;
    q.value = value;
    q.lo_num = b.lo_num;
    q.lo_den = b.lo_den;
    q.hi_num = b.hi_num;
    q.hi_den = b.hi_den;
    q
}

/// Nobody's share pays an expense, or is diluted by a priced deposit, under terms they did not sign.
fn require_all_signed(env: &Env, cfg: &VaultConfig) {
    if !MandateClient::new(env, &cfg.mandate).all_approved(&holders(env)) {
        fail(env, Error::HolderUnapproved);
    }
}

fn priced_entries(env: &Env) -> Vec<PricedEntry> {
    get(env, &Key::Priced).unwrap_or_else(|| Vec::new(env))
}

/// The entries of the last `period_secs`, and of them `member`'s: (count, ppm, value).
fn priced_sums(env: &Env, list: &Vec<PricedEntry>, member: Option<&Address>) -> (u32, u64, i128) {
    let mut out = (0u32, 0u64, 0i128);
    for e in list.iter() {
        if member.is_none_or(|m| &e.member == m) {
            out.0 += 1;
            out.1 = out
                .1
                .checked_add(e.ppm)
                .unwrap_or_else(|| fail(env, Error::Overflow));
            out.2 = add(env, out.2, e.value);
        }
    }
    out
}

fn recent(env: &Env, period_secs: u64) -> Vec<PricedEntry> {
    let now = env.ledger().timestamp();
    let mut kept = Vec::new(env);
    for e in priced_entries(env).iter() {
        if now.saturating_sub(e.at) < period_secs {
            kept.push_back(e);
        }
    }
    kept
}

/// The caps of 5.3, which hold whatever any price source says.
fn count_priced(env: &Env, s: &mut State, member: &Address, q: &Quote, terms: &Active) {
    let t = terms.params.price.get_unchecked(0);
    if q.value < MIN_PRICED_VALUE {
        fail(env, Error::PricedTooSmall);
    }
    let ppm_wide = ceil(env, q.value, PPM, add(env, q.held, q.value));
    let ppm = u64::try_from(ppm_wide).unwrap_or_else(|_| fail(env, Error::Overflow));
    let limit = |bps: u32| u64::from(bps) * 100;
    if ppm > limit(t.op.bps) || q.value > t.op.amount {
        fail(env, Error::PricedCap);
    }
    let mut list = recent(env, terms.params.period_secs);
    if list.len() >= MAX_PRICED_ENTRIES
        || priced_sums(env, &list, Some(member)).0 >= MAX_PRICED_PER_MEMBER
    {
        fail(env, Error::PricedCap);
    }
    list.push_back(PricedEntry {
        at: env.ledger().timestamp(),
        member: member.clone(),
        value: q.value,
        ppm,
    });
    for (cap, who) in [(&t.member, Some(member)), (&t.period, None)] {
        let (_, p, v) = priced_sums(env, &list, who);
        if p > limit(cap.bps) || v > cap.amount {
            fail(env, Error::PricedCap);
        }
    }
    s.life_ppm = s
        .life_ppm
        .checked_add(ppm)
        .unwrap_or_else(|| fail(env, Error::Overflow));
    if s.life_ppm > limit(t.life_bps) {
        fail(env, Error::PricedCap);
    }
    put(env, &Key::Priced, &list);
}

/// The XLM share may not end outside its bounds unless the deposit moved it towards them.
fn require_weight(env: &Env, t: &PriceTerms, q: &Quote, before: [i128; 2], after: [i128; 2]) {
    let vx0 = ceil(env, before[1], q.hi_num, q.hi_den);
    let vx1 = ceil(env, after[1], q.hi_num, q.hi_den);
    let t0 = add(env, before[0], vx0);
    let t1 = add(env, after[0], vx1);
    if t0 == 0 || t1 == 0 {
        return;
    }
    let wide = |x: i128, y: i128| {
        soroban_sdk::I256::from_i128(env, x).mul(&soroban_sdk::I256::from_i128(env, y))
    };
    let above = wide(vx1, BPS) > wide(t1, t.xlm_max_bps as i128);
    let below = wide(vx1, BPS) < wide(t1, t.xlm_min_bps as i128);
    if (above && wide(vx1, t0) > wide(vx0, t1)) || (below && wide(vx1, t0) < wide(vx0, t1)) {
        fail(env, Error::Weight);
    }
}

fn both(env: &Env, cfg: &VaultConfig, s: &State) -> [(i128, i128); 2] {
    [holdings(env, cfg, s, USDC), holdings(env, cfg, s, XLM)]
}

/// The shares and the amounts `deposit_ratio` takes.
fn quote_ratio(env: &Env, cfg: &VaultConfig, s: &State, max_in: [i128; 2]) -> (i128, [i128; 2]) {
    if max_in[0] < 0 || max_in[1] < 0 {
        fail(env, Error::BadAmount);
    }
    let held = both(env, cfg, s);
    let n = [counted(held[0]), counted(held[1])];
    if s.total == 0 {
        if cfg.mode != mode::MIXED {
            fail(env, Error::UseSingleDeposit);
        }
        if n[0] != 0 || n[1] != 0 {
            fail(env, Error::Unreconciled);
        }
        if max_in[0] < cfg.min_first.get_unchecked(0) || max_in[1] < cfg.min_first.get_unchecked(1)
        {
            fail(env, Error::BadAmount);
        }
        return (max_in[0], max_in);
    }
    let mut shares: Option<i128> = None;
    for i in 0..2 {
        if n[i] != 0 {
            let x = floor(env, max_in[i], s.total, n[i]);
            shares = Some(shares.map_or(x, |v| v.min(x)));
        }
    }
    let shares = shares.unwrap_or_else(|| fail(env, Error::Insolvent));
    let take = [
        ceil(env, shares, n[0], s.total),
        ceil(env, shares, n[1], s.total),
    ];
    (shares, take)
}

fn load_request(env: &Env, member: &Address, id: &BytesN<32>) -> Request {
    get(env, &Key::Request(member.clone(), id.clone()))
        .unwrap_or_else(|| fail(env, Error::NoRequest))
}

fn own_earmark(s: &State, r: &Request, asset: u32) -> i128 {
    if r.epoch.get_unchecked(asset) == s.epoch[asset as usize] {
        r.earmark.get_unchecked(asset)
    } else {
        0
    }
}

fn set_earmark(env: &Env, s: &mut State, r: &mut Request, asset: u32, amount: i128) {
    let i = asset as usize;
    s.earmarked[i] = add(
        env,
        s.earmarked[i],
        sub(env, amount, own_earmark(s, r, asset)),
    );
    r.earmark.set(asset, amount);
    r.epoch.set(asset, s.epoch[i]);
}

fn drop_request(env: &Env, s: &mut State, member: &Address, id: &BytesN<32>, mut r: Request) {
    for a in ASSETS {
        set_earmark(env, s, &mut r, a, 0);
    }
    env.storage()
        .persistent()
        .remove(&Key::Request(member.clone(), id.clone()));
    s.locked = sub(env, s.locked, r.shares);
    set_locked(env, member, sub(env, locked_of(env, member), r.shares));
}

/// The request's share of everything of one asset now, cash and pools.
fn claim_of(env: &Env, cfg: &VaultConfig, s: &State, shares: i128, asset: u32) -> i128 {
    floor(env, holdings(env, cfg, s, asset).0, shares, s.total)
}

fn buffered(env: &Env, claim: i128) -> i128 {
    add(env, claim, ceil(env, claim, EXIT_BUFFER_BPS, BPS))
}

/// Withdraws `ask` and returns what arrived in the vault; books it and closes an emptied position.
fn take_from_pool(
    env: &Env,
    cfg: &VaultConfig,
    s: &mut State,
    key: &PoolKey,
    ask: i128,
    reserve: &blend::Reserve,
) -> i128 {
    let token = token_of(cfg, key.asset);
    let before = balance(env, cfg, key.asset);
    let after = blend::withdraw(env, &key.pool, &token, ask);
    let got = sub(env, balance(env, cfg, key.asset), before);
    s.free[key.asset as usize] = add(env, s.free[key.asset as usize], got);
    if blend::b_tokens(&after, reserve) == 0 {
        close_pool(env, key);
    }
    got
}

struct Plan {
    out: [i128; 2],
    withdrawals: Vec<(PoolKey, i128, i128)>,
}

fn check_legs(env: &Env, open: &Vec<PoolKey>, forfeit: &Vec<Leg>) {
    let n = forfeit.len();
    for i in 0..n {
        let leg = forfeit.get_unchecked(i);
        let real = match &leg {
            Leg::Free(a) => *a <= XLM && !forfeit.contains(Leg::Reserved(*a)),
            Leg::Reserved(a) => *a <= XLM,
            Leg::Pool(pool, asset) => open.contains(PoolKey {
                pool: pool.clone(),
                asset: *asset,
            }),
        };
        if !real || forfeit.first_index_of(&leg) != Some(i) {
            fail(env, Error::BadLeg);
        }
    }
}

/// Per asset: the proportional slice of cash and of every pool; if a pool cannot pay its slice, or the
/// cash slice is held for queued exits, the whole claim from cash when cash covers it; otherwise the call
/// fails. Nothing is given up unless the member named the leg, and a forfeited pool is never read.
fn plan_exit(
    env: &Env,
    cfg: &VaultConfig,
    s: &State,
    shares: i128,
    forfeit: &Vec<Leg>,
    cash_fallback: bool,
) -> Plan {
    let open = pools(env);
    check_legs(env, &open, forfeit);
    let mut plan = Plan {
        out: [0; 2],
        withdrawals: Vec::new(env),
    };
    for a in ASSETS {
        let i = a as usize;
        let token = token_of(cfg, a);
        let no_cash = forfeit.contains(Leg::Free(a));
        let unreserved = forfeit.contains(Leg::Reserved(a));
        let cash = s.free[i];
        let have = available(s, a, 0);
        let slice = if no_cash {
            0
        } else {
            floor(env, if unreserved { have } else { cash }, shares, s.total)
        };
        let mut slices: Vec<(PoolKey, i128, i128)> = Vec::new(env);
        let mut everything = cash;
        let mut out = slice;
        let mut payable = slice <= have;
        for k in open.iter() {
            if k.asset != a || forfeit.contains(Leg::Pool(k.pool.clone(), a)) {
                continue;
            }
            let p = blend::position(env, &k.pool, &token);
            everything = add(env, everything, p.floor(env));
            let expect = p.value_of(env, floor(env, p.b_tokens, shares, s.total));
            if expect > 0 {
                payable &= p.payable(env, &k.pool, &token, expect) == expect;
                // The last shares ask for one atom more, so the pool burns the whole position.
                let ask = if shares == s.total {
                    add(env, expect, 1)
                } else {
                    expect
                };
                slices.push_back((k, ask, expect));
                out = add(env, out, expect);
            }
        }
        if payable {
            plan.withdrawals.append(&slices);
            plan.out[i] = out;
        } else {
            let claim = floor(env, everything, shares, s.total);
            if !cash_fallback || no_cash || claim > have {
                fail(env, Error::InsufficientLiquidity);
            }
            plan.out[i] = claim;
        }
    }
    plan
}

/// Does what the plan says: withdraws from the pools, burns and pays `member`.
fn settle(env: &Env, cfg: &VaultConfig, s: &mut State, member: &Address, shares: i128, plan: Plan) {
    for (key, ask, expect) in plan.withdrawals.iter() {
        let token = token_of(cfg, key.asset);
        let reserve = blend::PoolClient::new(env, &key.pool).get_reserve(&token);
        if take_from_pool(env, cfg, s, &key, ask, &reserve) != expect {
            fail(env, Error::TransferMismatch);
        }
    }
    burn(env, s, member, shares);
    for a in ASSETS {
        let i = a as usize;
        s.free[i] = sub(env, s.free[i], plan.out[i]);
        pay(env, cfg, a, member, plan.out[i]);
    }
}

/// Required cash after an agent action: the reserve plus the queued requests' part.
fn require_cash(env: &Env, a: &Active, s: &State, asset: u32, total_of_asset: i128) {
    let terms = a.params.assets.get_unchecked(asset);
    let need = add(
        env,
        ceil(env, total_of_asset, terms.min_liquid_bps as i128, BPS),
        ceil(env, total_of_asset, s.locked, s.total),
    );
    if s.free[asset as usize] < need {
        fail(env, Error::LiquidReserve);
    }
}

/// `sha256(A(member) || A(receiver) || nonce)`: the id commits to both.
fn intent_id(env: &Env, member: &Address, receiver: &Address, nonce: &BytesN<32>) -> BytesN<32> {
    let mut bytes: Bytes = member.clone().to_xdr(env);
    bytes.append(&receiver.clone().to_xdr(env));
    bytes.append(&Bytes::from_array(env, &nonce.to_array()));
    env.crypto().sha256(&bytes).into()
}

fn load_intent(env: &Env, id: &BytesN<32>) -> Intent {
    get(env, &Key::Intent(id.clone())).unwrap_or_else(|| reject(env, IntentError::NoIntent))
}

fn intent_used(env: &Env, id: &BytesN<32>) -> bool {
    get::<_, bool>(env, &Key::IntentUsed(id.clone())).is_some()
}

/// The shares an arrival of `amount` USDC mints for this member, or the refusal. Never priced.
fn intent_shares(env: &Env, cfg: &VaultConfig, s: &State, amount: i128, min_shares: i128) -> i128 {
    let held = both(env, cfg, s);
    let q = quote(env, cfg, s.total, held, USDC, amount, false, None);
    require_minted(env, q.shares, min_shares);
    q.shares
}

#[contract]
pub struct AssetVault;

#[contractimpl]
impl AssetVault {
    pub fn __constructor(env: Env, config: VaultConfig) {
        let c = &config;
        let mixed = c.mode == mode::MIXED;
        let mut ok = c.mode <= mode::MIXED
            && c.min_first.len() == 2
            && c.min_first.iter().all(|m| m >= MIN_MINT)
            && c.oracle.len() == u32::from(mixed)
            && (mixed || !c.allow_priced_deposit)
            && c.usdc != c.xlm
            && c.mandate != c.authority;
        for t in [&c.usdc, &c.xlm] {
            ok = ok && token::Client::new(&env, t).decimals() == 7;
        }
        if ok && mixed {
            let o = c.oracle.get_unchecked(0);
            ok = env.ledger().network_id().to_array() == TESTNET
                && price::decimals_ok(&env, &o)
                && o.reflector.executable() == Some(Executable::Wasm(o.reflector_hash.clone()))
                && o.chainlink.executable() == Some(Executable::Wasm(o.chainlink_hash.clone()));
        }
        if !ok {
            fail(&env, Error::BadConfig);
        }
        env.storage().instance().set(&Key::Config, &config);
    }

    /// Shares for one asset. `payer` signs too when it is not the member.
    #[allow(clippy::too_many_arguments)]
    pub fn deposit(
        env: Env,
        payer: Address,
        member: Address,
        asset: u32,
        amount: i128,
        min_shares: i128,
        mandate_hash: BytesN<32>,
        deadline: u64,
        op_id: BytesN<32>,
        allow_priced: bool,
    ) -> i128 {
        if payer != member {
            payer.require_auth();
        }
        member.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        if env.ledger().timestamp() > deadline {
            fail(&env, Error::DeadlinePassed);
        }
        use_op(&env, &member, &op_id);
        let terms = require_entry(&env, &cfg, &member, &mandate_hash);
        if !mode::allows(cfg.mode, asset) {
            fail(&env, Error::BadAsset);
        }
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        let held = both(&env, &cfg, &s);
        let q = quote(
            &env,
            &cfg,
            s.total,
            held,
            asset,
            amount,
            allow_priced,
            Some(&terms),
        );
        require_minted(&env, q.shares, min_shares);
        if q.priced {
            require_all_signed(&env, &cfg);
            count_priced(&env, &mut s, &member, &q, &terms);
            let before = [held[0].1, held[1].1];
            let mut after = before;
            after[asset as usize] = add(&env, after[asset as usize], amount);
            let t = terms.params.price.get_unchecked(0);
            require_weight(&env, &t, &q, before, after);
        }
        pull(&env, &cfg, asset, &payer, amount);
        s.free[asset as usize] = add(&env, s.free[asset as usize], amount);
        mint(&env, &mut s, &member, q.shares);
        save_state(&env, &s);
        Deposit {
            member,
            payer,
            asset,
            amount,
            shares: q.shares,
            priced: q.priced,
            value: q.value,
            held: q.held,
            lo_num: q.lo_num,
            lo_den: q.lo_den,
            hi_num: q.hi_num,
            hi_den: q.hi_den,
            op_id,
            epoch: terms.epoch,
            mandate: terms.hash,
        }
        .publish(&env);
        q.shares
    }

    /// Both assets in the group's own ratio, without a price. Returns `(shares, usdc, xlm)`.
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_ratio(
        env: Env,
        payer: Address,
        member: Address,
        max_usdc: i128,
        max_xlm: i128,
        min_shares: i128,
        mandate_hash: BytesN<32>,
        deadline: u64,
        op_id: BytesN<32>,
    ) -> (i128, i128, i128) {
        if payer != member {
            payer.require_auth();
        }
        member.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        if env.ledger().timestamp() > deadline {
            fail(&env, Error::DeadlinePassed);
        }
        use_op(&env, &member, &op_id);
        let a = require_entry(&env, &cfg, &member, &mandate_hash);
        let (shares, take) = quote_ratio(&env, &cfg, &s, [max_usdc, max_xlm]);
        require_minted(&env, shares, min_shares);
        for a in ASSETS {
            let i = a as usize;
            if take[i] > 0 {
                pull(&env, &cfg, a, &payer, take[i]);
                s.free[i] = add(&env, s.free[i], take[i]);
            }
        }
        mint(&env, &mut s, &member, shares);
        save_state(&env, &s);
        DepositRatio {
            member,
            payer,
            shares,
            usdc: take[0],
            xlm: take[1],
            op_id,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
        (shares, take[0], take[1])
    }

    /// The exit that needs no price, mandate, agent or authority. Returns `(usdc, xlm)`.
    pub fn redeem_in_kind(
        env: Env,
        member: Address,
        shares: i128,
        min_usdc: i128,
        min_xlm: i128,
        forfeit: Vec<Leg>,
        op_id: BytesN<32>,
    ) -> (i128, i128) {
        member.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        use_op(&env, &member, &op_id);
        if shares <= 0 {
            fail(&env, Error::BadAmount);
        }
        if shares > shares_of(&env, &member) - locked_of(&env, &member) {
            fail(&env, Error::InsufficientShares);
        }
        let plan = plan_exit(&env, &cfg, &s, shares, &forfeit, true);
        let out = plan.out;
        // A refusal undoes the whole call, so these come first without changing anything.
        if out[0] < min_usdc || out[1] < min_xlm {
            fail(&env, Error::MinOut);
        }
        if out[0] == 0 && out[1] == 0 {
            fail(&env, Error::NothingToPay);
        }
        settle(&env, &cfg, &mut s, &member, shares, plan);
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        RedeemInKind {
            member,
            shares,
            usdc: out[0],
            xlm: out[1],
            forfeit,
            op_id,
            epoch,
            mandate,
        }
        .publish(&env);
        (out[0], out[1])
    }

    pub fn request_redeem(
        env: Env,
        member: Address,
        shares: i128,
        min_usdc: i128,
        min_xlm: i128,
        deadline: u64,
        op_id: BytesN<32>,
    ) {
        member.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        use_op(&env, &member, &op_id);
        if shares <= 0 || min_usdc < 0 || min_xlm < 0 {
            fail(&env, Error::BadAmount);
        }
        let now = env.ledger().timestamp();
        if deadline < now {
            fail(&env, Error::DeadlinePassed);
        }
        if deadline - now > MAX_REDEEM_SECS {
            fail(&env, Error::DeadlineTooFar);
        }
        let locked = locked_of(&env, &member);
        if shares > shares_of(&env, &member) - locked {
            fail(&env, Error::InsufficientShares);
        }
        let request = Request {
            shares,
            min_usdc,
            min_xlm,
            deadline,
            earmark: vec![&env, 0, 0],
            epoch: vec![&env, s.epoch[0], s.epoch[1]],
        };
        put(&env, &Key::Request(member.clone(), op_id.clone()), &request);
        set_locked(&env, &member, add(&env, locked, shares));
        s.locked = add(&env, s.locked, shares);
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        RequestRedeem {
            member,
            id: op_id,
            shares,
            min_usdc,
            min_xlm,
            deadline,
            epoch,
            mandate,
        }
        .publish(&env);
    }

    /// Takes from one pool at most what the claim lacks plus the buffer, and holds it for this request.
    pub fn unwind_for_exit(
        env: Env,
        member: Address,
        id: BytesN<32>,
        pool: Address,
        asset: u32,
    ) -> i128 {
        member.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        let mut r = load_request(&env, &member, &id);
        if env.ledger().timestamp() > r.deadline {
            fail(&env, Error::DeadlinePassed);
        }
        let key = PoolKey {
            pool: pool.clone(),
            asset,
        };
        if !pools(&env).contains(&key) {
            fail(&env, Error::UnknownPool);
        }
        let claim = claim_of(&env, &cfg, &s, r.shares, asset);
        let own = own_earmark(&s, &r, asset);
        let have = available(&s, asset, own);
        if claim <= have {
            fail(&env, Error::NothingToUnwind);
        }
        let token = token_of(&cfg, asset);
        let p = blend::position(&env, &pool, &token);
        let want = (buffered(&env, claim) - have).min(p.floor(&env));
        let amount = p.payable(&env, &pool, &token, want);
        if amount <= 0 {
            fail(&env, Error::InsufficientLiquidity);
        }
        let got = take_from_pool(&env, &cfg, &mut s, &key, amount, &p.reserve);
        if got <= 0 || got > amount {
            fail(&env, Error::TransferMismatch);
        }
        set_earmark(&env, &mut s, &mut r, asset, add(&env, own, got));
        put(&env, &Key::Request(member.clone(), id.clone()), &r);
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        UnwindForExit {
            member,
            id,
            pool,
            asset,
            received: got,
            epoch,
            mandate,
        }
        .publish(&env);
        got
    }

    /// Anyone may call: pays the stored member the whole claim from cash.
    pub fn process_redemption(env: Env, member: Address, id: BytesN<32>) -> (i128, i128) {
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        let r = load_request(&env, &member, &id);
        if env.ledger().timestamp() > r.deadline {
            fail(&env, Error::DeadlinePassed);
        }
        let out = [
            claim_of(&env, &cfg, &s, r.shares, USDC),
            claim_of(&env, &cfg, &s, r.shares, XLM),
        ];
        if out[0] == 0 && out[1] == 0 {
            fail(&env, Error::NothingToPay);
        }
        if out[0] < r.min_usdc || out[1] < r.min_xlm {
            fail(&env, Error::MinOut);
        }
        for a in ASSETS {
            if out[a as usize] > available(&s, a, own_earmark(&s, &r, a)) {
                fail(&env, Error::InsufficientLiquidity);
            }
        }
        let shares = r.shares;
        drop_request(&env, &mut s, &member, &id, r);
        burn(&env, &mut s, &member, shares);
        for a in ASSETS {
            let i = a as usize;
            s.free[i] = sub(&env, s.free[i], out[i]);
            pay(&env, &cfg, a, &member, out[i]);
        }
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        ProcessRedemption {
            member,
            id,
            shares,
            usdc: out[0],
            xlm: out[1],
            epoch,
            mandate,
        }
        .publish(&env);
        (out[0], out[1])
    }

    /// Anyone may call: frees what an earmark holds above the claim plus buffer, after a loss.
    pub fn release_excess(env: Env, member: Address, id: BytesN<32>) -> (i128, i128) {
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        let mut r = load_request(&env, &member, &id);
        let mut freed = [0i128; 2];
        for a in ASSETS {
            let own = own_earmark(&s, &r, a);
            if own == 0 {
                continue;
            }
            let keep = buffered(&env, claim_of(&env, &cfg, &s, r.shares, a));
            if own > keep {
                freed[a as usize] = own - keep;
                set_earmark(&env, &mut s, &mut r, a, keep);
            }
        }
        put(&env, &Key::Request(member.clone(), id.clone()), &r);
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        ReleaseExcess {
            member,
            id,
            usdc: freed[0],
            xlm: freed[1],
            epoch,
            mandate,
        }
        .publish(&env);
        (freed[0], freed[1])
    }

    /// The member while the request is live; anyone once it has expired.
    pub fn cancel_redeem(env: Env, caller: Address, member: Address, id: BytesN<32>) {
        let cfg = config(&env);
        let r = load_request(&env, &member, &id);
        if env.ledger().timestamp() <= r.deadline {
            if caller != member {
                fail(&env, Error::NotOwner);
            }
            caller.require_auth();
        }
        let mut s = synced(&env, &cfg);
        let shares = r.shares;
        let released = [own_earmark(&s, &r, USDC), own_earmark(&s, &r, XLM)];
        drop_request(&env, &mut s, &member, &id, r);
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        CancelRedeem {
            member,
            caller,
            id,
            shares,
            usdc_released: released[0],
            xlm_released: released[1],
            epoch,
            mandate,
        }
        .publish(&env);
    }

    /// A member of the active terms pays a former holder out so that expenses can go on: all their shares,
    /// the proportional slice of every leg or nothing, to their own address. The caller chooses nothing.
    pub fn pay_out_former(env: Env, member: Address, holder: Address) -> (i128, i128) {
        member.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        let a = active_terms(&env, &cfg);
        let c = MandateClient::new(&env, &cfg.mandate).consent(&holder);
        if !a.params.members.contains(&member) {
            fail(&env, Error::NotMember);
        }
        if c.member || c.pending {
            refuse_payout(&env, PayoutError::NotFormerHolder);
        }
        let shares = shares_of(&env, &holder);
        if shares == 0 {
            fail(&env, Error::InsufficientShares);
        }
        if c.approved {
            refuse_payout(&env, PayoutError::HolderApproved);
        }
        if env.ledger().timestamp() < c.active_since.saturating_add(FORMER_PAYOUT_WAIT) {
            refuse_payout(&env, PayoutError::PayoutTooSoon);
        }
        if locked_of(&env, &holder) != 0 {
            refuse_payout(&env, PayoutError::HolderQueued);
        }
        let plan = plan_exit(&env, &cfg, &s, shares, &Vec::new(&env), false);
        let out = plan.out;
        settle(&env, &cfg, &mut s, &holder, shares, plan);
        save_state(&env, &s);
        PayOutFormer {
            member,
            holder,
            shares,
            usdc: out[0],
            xlm: out[1],
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
        (out[0], out[1])
    }

    /// The only agent entry. Returns the measured effect in atoms.
    pub fn execute(env: Env, ticket: Ticket) -> i128 {
        ticket.agent.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        AuthorityClient::new(&env, &cfg.authority).consume(&ticket);
        let a = active_terms(&env, &cfg);
        // The vault checks its mandate itself and does not rely on the authority's wiring.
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
        if ticket.amount <= 0 || ticket.min_effect < 0 {
            fail(&env, Error::BadAmount);
        }
        let asset = a
            .params
            .asset_index(&ticket.asset)
            .filter(|i| mode::allows(cfg.mode, *i) && ticket.asset == token_of(&cfg, *i))
            .unwrap_or_else(|| fail(&env, Error::BadAsset));
        let i = asset as usize;
        let key = PoolKey {
            pool: ticket.pool.clone(),
            asset,
        };
        let pool_rule = || {
            let rule = a
                .params
                .rule(&ticket.pool, asset)
                .unwrap_or_else(|| fail(&env, Error::UnknownPool));
            // A withdrawal needs an open position too, before the code is looked at.
            if ticket.action == action::WITHDRAW && !pools(&env).contains(&key) {
                fail(&env, Error::UnknownPool);
            }
            if ticket.pool.executable() != Some(Executable::Wasm(rule.wasm_hash.clone())) {
                fail(&env, Error::PoolCodeMismatch);
            }
            rule
        };
        let effect = match ticket.action {
            action::SUPPLY => {
                if s.total == 0 {
                    fail(&env, Error::Insolvent);
                }
                let rule = pool_rule();
                let open = pools(&env);
                if !open.contains(&key)
                    && open.iter().filter(|k| k.asset == asset).count() as u32
                        >= MAX_POOLS_PER_ASSET
                {
                    fail(&env, Error::TooManyPools);
                }
                if ticket.amount > available(&s, asset, 0) {
                    fail(&env, Error::InsufficientLiquidity);
                }
                let before = blend::position(&env, &ticket.pool, &ticket.asset);
                let cash = balance(&env, &cfg, asset);
                let after = blend::supply(&env, &ticket.pool, &ticket.asset, ticket.amount);
                if sub(&env, cash, balance(&env, &cfg, asset)) != ticket.amount {
                    fail(&env, Error::TransferMismatch);
                }
                s.free[i] = sub(&env, s.free[i], ticket.amount);
                let now_b = blend::b_tokens(&after, &before.reserve);
                let worth = before.value_of(&env, now_b);
                let gain = sub(&env, worth, before.floor(&env));
                if gain <= 0 || gain < ticket.min_effect {
                    fail(&env, Error::MinEffect);
                }
                open_pool(&env, &key);
                let total = holdings(&env, &cfg, &s, asset).0;
                require_cash(&env, &a, &s, asset, total);
                if worth > floor(&env, total, rule.max_exposure_bps as i128, BPS) {
                    fail(&env, Error::Exposure);
                }
                gain
            }
            action::WITHDRAW => {
                pool_rule();
                let p = blend::position(&env, &ticket.pool, &ticket.asset);
                if ticket.amount > p.floor(&env) {
                    fail(&env, Error::BadAmount);
                }
                // The whole amount or nothing: a ticket may not accept a short payment from a pool.
                if ticket.min_effect < ticket.amount {
                    fail(&env, Error::MinEffect);
                }
                let got = take_from_pool(&env, &cfg, &mut s, &key, ticket.amount, &p.reserve);
                if got <= 0 || got > ticket.amount {
                    fail(&env, Error::TransferMismatch);
                }
                if got < ticket.min_effect {
                    fail(&env, Error::MinEffect);
                }
                got
            }
            action::EXPENSE => {
                let terms = a.params.assets.get_unchecked(asset);
                if !a.params.expense_payee.contains(&ticket.pool)
                    || pools(&env).iter().any(|k| k.pool == ticket.pool)
                {
                    fail(&env, Error::ExpenseDenied);
                }
                if s.total == 0 {
                    fail(&env, Error::Insolvent);
                }
                require_all_signed(&env, &cfg);
                if ticket.amount > terms.expense_max_op {
                    fail(&env, Error::ExpenseCap);
                }
                let now = env.ledger().timestamp();
                let key = Key::ExpenseWindow(asset);
                let mut window: Window = get(&env, &key).unwrap_or(Window { start: 0, used: 0 });
                if now.saturating_sub(window.start) >= a.params.period_secs {
                    window = Window {
                        start: now,
                        used: 0,
                    };
                }
                window.used = add(&env, window.used, ticket.amount);
                if window.used > terms.expense_max_period {
                    fail(&env, Error::ExpenseCap);
                }
                if ticket.amount > available(&s, asset, 0) {
                    fail(&env, Error::InsufficientLiquidity);
                }
                put(&env, &key, &window);
                s.free[i] = sub(&env, s.free[i], ticket.amount);
                let total = holdings(&env, &cfg, &s, asset).0;
                require_cash(&env, &a, &s, asset, total);
                pay(&env, &cfg, asset, &ticket.pool, ticket.amount);
                ticket.amount
            }
            _ => fail(&env, Error::BadAction),
        };
        save_state(&env, &s);
        Execute {
            agent: ticket.agent,
            lease: ticket.lease,
            action: ticket.action,
            pool: ticket.pool,
            asset,
            amount: ticket.amount,
            effect,
            nonce: ticket.nonce,
            snapshot_hash: ticket.snapshot_hash,
            plan_hash: ticket.plan_hash,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
        effect
    }

    /// Anyone may call: extends the instance, the code and the live entries. A member's own requests,
    /// used ids and intents are restored by the transaction that touches them.
    pub fn keep_alive(env: Env) {
        extend_instance(&env);
        extend(&env, &Key::Book);
        extend(&env, &Key::Pools);
        extend(&env, &Key::Holders);
        extend(&env, &Key::Priced);
        for h in holders(&env).iter() {
            extend(&env, &Key::Shares(h.clone()));
            extend(&env, &Key::Locked(h));
        }
    }

    // ---- receiver intents (USDC_ONLY) ----

    pub fn register_intent(env: Env, intent: Intent, nonce: BytesN<32>, min_amount: i128) {
        intent.member.require_auth();
        let cfg = config(&env);
        let s = synced(&env, &cfg);
        if cfg.mode != mode::USDC_ONLY {
            fail(&env, Error::BadAsset);
        }
        let a = require_terms(&env, &cfg, &intent.member, &intent.mandate_hash);
        if min_amount <= 0 || min_amount > intent.max_amount || intent.min_shares < MIN_MINT {
            fail(&env, Error::BadAmount);
        }
        if intent.expires_at <= env.ledger().timestamp() {
            fail(&env, Error::DeadlinePassed);
        }
        if intent.receiver == env.current_contract_address()
            || intent.id != intent_id(&env, &intent.member, &intent.receiver, &nonce)
        {
            reject(&env, IntentError::IntentMismatch);
        }
        if get::<_, Intent>(&env, &Key::Intent(intent.id.clone())).is_some() {
            reject(&env, IntentError::IntentExists);
        }
        intent_shares(&env, &cfg, &s, min_amount, intent.min_shares);
        put(&env, &Key::Intent(intent.id.clone()), &intent);
        put(&env, &Key::IntentMin(intent.id.clone()), &min_amount);
        save_state(&env, &s);
        RegisterIntent {
            member: intent.member,
            id: intent.id,
            receiver: intent.receiver,
            max_amount: intent.max_amount,
            min_amount,
            min_shares: intent.min_shares,
            expires_at: intent.expires_at,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
    }

    pub fn deposit_from(env: Env, receiver: Address, intent_id: BytesN<32>, amount: i128) -> i128 {
        receiver.require_auth();
        let cfg = config(&env);
        let mut s = synced(&env, &cfg);
        if cfg.mode != mode::USDC_ONLY {
            fail(&env, Error::BadAsset);
        }
        let intent = load_intent(&env, &intent_id);
        if intent.receiver != receiver {
            reject(&env, IntentError::IntentMismatch);
        }
        if intent_used(&env, &intent_id) {
            reject(&env, IntentError::IntentUsed);
        }
        if amount <= 0 || amount > intent.max_amount {
            fail(&env, Error::BadAmount);
        }
        if env.ledger().timestamp() >= intent.expires_at {
            fail(&env, Error::DeadlinePassed);
        }
        let a = require_entry(&env, &cfg, &intent.member, &intent.mandate_hash);
        let shares = intent_shares(&env, &cfg, &s, amount, intent.min_shares);
        put(&env, &Key::IntentUsed(intent_id.clone()), &true);
        pull(&env, &cfg, USDC, &receiver, amount);
        s.free[0] = add(&env, s.free[0], amount);
        mint(&env, &mut s, &intent.member, shares);
        save_state(&env, &s);
        DepositFrom {
            member: intent.member,
            id: intent_id,
            receiver,
            amount,
            shares,
            epoch: a.epoch,
            mandate: a.hash,
        }
        .publish(&env);
        shares
    }

    pub fn cancel_intent(env: Env, member: Address, id: BytesN<32>) {
        member.require_auth();
        let cfg = config(&env);
        let s = synced(&env, &cfg);
        let intent = load_intent(&env, &id);
        if intent.member != member {
            fail(&env, Error::NotOwner);
        }
        if intent_used(&env, &id) {
            reject(&env, IntentError::IntentUsed);
        }
        put(&env, &Key::IntentUsed(id.clone()), &true);
        save_state(&env, &s);
        let (epoch, mandate) = no_mandate(&env);
        CancelIntent {
            member,
            id,
            epoch,
            mandate,
        }
        .publish(&env);
    }

    pub fn intent(env: Env, id: BytesN<32>) -> Option<Intent> {
        get(&env, &Key::Intent(id))
    }

    /// True only when `deposit_from` would accept every arrival from the intent's smallest amount to its
    /// largest. Never traps on a pool, so the receiver's recovery is never blocked by one.
    pub fn intent_live(env: Env, id: BytesN<32>) -> bool {
        let cfg = config(&env);
        if cfg.mode != mode::USDC_ONLY || intent_used(&env, &id) {
            return false;
        }
        let (Some(intent), Some(min_amount)) = (
            get::<_, Intent>(&env, &Key::Intent(id.clone())),
            get::<_, i128>(&env, &Key::IntentMin(id)),
        ) else {
            return false;
        };
        let now = env.ledger().timestamp();
        let Some(a) = MandateClient::new(&env, &cfg.mandate).active() else {
            return false;
        };
        let list = holders(&env);
        if now >= intent.expires_at
            || a.paused
            || now >= a.params.expires_at
            || a.hash != intent.mandate_hash
            || !a.params.members.contains(&intent.member)
            || (!list.contains(&intent.member) && list.len() >= MAX_HOLDERS)
        {
            return false;
        }
        let s = synced(&env, &cfg);
        let token = token_of(&cfg, USDC);
        let mut held = (s.free[0], s.free[0]);
        for k in pools(&env).iter() {
            let Some(p) = blend::try_position(&env, &k.pool, &token) else {
                return false;
            };
            let (Some(down), Some(up)) = (
                held.0.checked_add(p.floor(&env)),
                held.1.checked_add(p.ceil(&env)),
            ) else {
                return false;
            };
            held = (down, up);
        }
        // The same rules as `quote`, answered instead of trapped.
        let n = counted(held);
        let shares = if s.total == 0 {
            if n != 0 || min_amount < cfg.min_first.get_unchecked(0) {
                return false;
            }
            min_amount
        } else if n == 0 {
            return false;
        } else {
            match mul_div_floor(&env, min_amount, s.total, n) {
                Some(v) => v,
                None => return false,
            }
        };
        shares >= MIN_MINT && shares >= intent.min_shares
    }

    // ---- reads ----

    pub fn preview_deposit(env: Env, asset: u32, amount: i128) -> Quote {
        let cfg = config(&env);
        if !mode::allows(cfg.mode, asset) {
            fail(&env, Error::BadAsset);
        }
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        let s = synced(&env, &cfg);
        let held = both(&env, &cfg, &s);
        quote(&env, &cfg, s.total, held, asset, amount, true, None)
    }

    pub fn preview_deposit_ratio(env: Env, max_usdc: i128, max_xlm: i128) -> (i128, i128, i128) {
        let cfg = config(&env);
        let s = synced(&env, &cfg);
        let (shares, take) = quote_ratio(&env, &cfg, &s, [max_usdc, max_xlm]);
        (shares, take[0], take[1])
    }

    /// What the proportional path pays, ignoring pool liquidity and earmarks.
    pub fn preview_redeem(env: Env, shares: i128) -> (i128, i128) {
        let cfg = config(&env);
        let s = synced(&env, &cfg);
        if shares <= 0 || shares > s.total {
            fail(&env, Error::InsufficientShares);
        }
        let mut out = [
            floor(&env, s.free[0], shares, s.total),
            floor(&env, s.free[1], shares, s.total),
        ];
        for k in pools(&env).iter() {
            let p = blend::position(&env, &k.pool, &token_of(&cfg, k.asset));
            let slice = p.value_of(&env, floor(&env, p.b_tokens, shares, s.total));
            out[k.asset as usize] = add(&env, out[k.asset as usize], slice);
        }
        (out[0], out[1])
    }

    pub fn price(env: Env) -> Band {
        let cfg = config(&env);
        if cfg.mode != mode::MIXED {
            fail(&env, Error::BadAsset);
        }
        let terms = active_terms(&env, &cfg);
        match (cfg.oracle.get(0), terms.params.price.get(0)) {
            (Some(o), Some(t)) => price::band(&env, &o, &t),
            _ => fail(&env, Error::PricedDisabled),
        }
    }

    /// What is held of each asset, rounded down.
    pub fn valuation(env: Env) -> (i128, i128) {
        let cfg = config(&env);
        let s = synced(&env, &cfg);
        (
            holdings(&env, &cfg, &s, USDC).0,
            holdings(&env, &cfg, &s, XLM).0,
        )
    }

    pub fn priced_room(env: Env, member: Address) -> PricedRoom {
        let cfg = config(&env);
        let period = active_terms(&env, &cfg).params.period_secs;
        let list = recent(&env, period);
        let (entries, ppm, value) = priced_sums(&env, &list, None);
        let (member_entries, member_ppm, member_value) = priced_sums(&env, &list, Some(&member));
        PricedRoom {
            group_ppm: ppm,
            group_value: value,
            group_entries: entries,
            member_ppm,
            member_value,
            member_entries,
            life_ppm: load_state(&env).life_ppm,
            oldest_at: list.get(0).map_or(0, |e| e.at),
        }
    }

    pub fn config(env: Env) -> VaultConfig {
        config(&env)
    }

    pub fn book(env: Env) -> Book {
        let s = load_state(&env);
        Book {
            free: vec![&env, s.free[0], s.free[1]],
            earmarked: vec![&env, s.earmarked[0], s.earmarked[1]],
            earmark_epoch: vec![&env, s.epoch[0], s.epoch[1]],
            total_shares: s.total,
            locked: s.locked,
            priced_life_ppm: s.life_ppm,
        }
    }

    pub fn pools(env: Env) -> Vec<PoolKey> {
        pools(&env)
    }

    pub fn priced(env: Env) -> Vec<PricedEntry> {
        priced_entries(&env)
    }

    pub fn shares(env: Env, member: Address) -> i128 {
        shares_of(&env, &member)
    }

    pub fn locked(env: Env, member: Address) -> i128 {
        locked_of(&env, &member)
    }

    pub fn holders(env: Env) -> Vec<Address> {
        holders(&env)
    }

    pub fn request(env: Env, member: Address, id: BytesN<32>) -> Option<Request> {
        get(&env, &Key::Request(member, id))
    }
}
