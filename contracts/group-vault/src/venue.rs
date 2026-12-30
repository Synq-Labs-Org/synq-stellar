//! Venue positions (`docs/architecture/VENUES.md`): the vault holds the venue's receipt token and tracks
//! the amount itself, so an unsolicited receipt transfer never changes NAV. Nothing here trusts a venue's
//! return value: every effect is a measured balance change.
//!
//! The vault-wide guard against a venue calling back into the vault is the host's: it refuses contract
//! re-entry.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contracttype, symbol_short, token, vec, Address, Env, IntoVal, Vec,
};
use sync_common::{
    action, get, mul_div_ceil, put, ActiveMandate, PoolRule, Ticket, VenueClient, BPS,
    MAX_VAULT_POOLS,
};

use crate::{
    add, amount_of, balance, fail, floor, mandate, pools, sub, sub_balance, unearmarked, valuation,
    Config, Error, Key, Unwound,
};

/// The vault's position in one venue.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VenuePosition {
    pub receipt: Address,
    /// Receipt atoms bought through `enter` and not yet sold.
    pub held: i128,
}

#[contracttype]
#[derive(Clone)]
enum VenueKey {
    /// Venues with a non-zero position.
    List,
    Position(Address),
}

pub fn is_venue_action(a: u32) -> bool {
    a == action::ENTER || a == action::EXIT
}

fn list(env: &Env) -> Vec<Address> {
    get(env, &VenueKey::List).unwrap_or_else(|| Vec::new(env))
}

/// Number of venue positions; they share `MAX_VAULT_POOLS` with pool positions.
pub fn count(env: &Env) -> u32 {
    list(env).len()
}

pub fn position(env: &Env, venue: &Address) -> Option<VenuePosition> {
    get(env, &VenueKey::Position(venue.clone()))
}

/// True when `token` is the receipt of an open venue position.
pub fn is_receipt(env: &Env, token: &Address) -> bool {
    list(env)
        .iter()
        .any(|v| position(env, &v).is_some_and(|p| &p.receipt == token))
}

/// Every open venue position. No venue is called.
pub(crate) fn positions(env: &Env) -> Vec<(Address, VenuePosition)> {
    let mut all = Vec::new(env);
    for venue in list(env).iter() {
        if let Some(p) = position(env, &venue) {
            all.push_back((venue, p));
        }
    }
    all
}

fn value(env: &Env, venue: &Address, receipts: i128) -> i128 {
    let v = VenueClient::new(env, venue).value(&receipts);
    if v < 0 {
        fail(env, Error::VenueValue);
    }
    v
}

/// The position as far as the vault really holds it: receipts lost or clawed back are not counted, and
/// receipts above the tracked amount (a donation) are not either. Trades persist the smaller number.
fn backed(env: &Env, venue: &Address) -> Option<VenuePosition> {
    let mut p = position(env, venue)?;
    let there = token::Client::new(env, &p.receipt).balance(&env.current_contract_address());
    p.held = p.held.min(there);
    Some(p)
}

/// Sum of `value(backed receipts)`. A venue that cannot price makes this, and so NAV, fail.
pub fn total_value(env: &Env) -> i128 {
    let mut total = 0i128;
    for venue in list(env).iter() {
        if let Some(p) = backed(env, &venue) {
            // Nothing left means nothing to price, so a dead venue does not block the rest.
            if p.held > 0 {
                total = add(env, total, value(env, &venue, p.held));
            }
        }
    }
    total
}

/// The position to add to on `enter`. A new one needs a free slot and a receipt that is neither the base
/// asset nor the receipt of another open position.
fn open(env: &Env, cfg: &Config, venue: &Address) -> VenuePosition {
    let Ok(Ok(receipt)) = VenueClient::new(env, venue).try_receipt() else {
        fail(env, Error::BadVenue);
    };
    if let Some(p) = backed(env, venue) {
        if p.receipt != receipt {
            fail(env, Error::BadVenue);
        }
        return p;
    }
    if receipt == cfg.asset || is_receipt(env, &receipt) {
        fail(env, Error::ReceiptConflict);
    }
    if pools(env).len() + count(env) >= MAX_VAULT_POOLS {
        fail(env, Error::TooManyPools);
    }
    VenuePosition { receipt, held: 0 }
}

pub(crate) fn store(env: &Env, venue: &Address, p: &VenuePosition) {
    let mut l = list(env);
    let key = VenueKey::Position(venue.clone());
    match (l.first_index_of(venue), p.held == 0) {
        (Some(i), true) => {
            l.remove(i);
            put(env, &VenueKey::List, &l);
            env.storage().persistent().remove(&key);
        }
        (None, false) => {
            l.push_back(venue.clone());
            put(env, &VenueKey::List, &l);
            put(env, &key, p);
        }
        _ => put(env, &key, p),
    }
}

/// Authorizes exactly one `token.transfer(vault, venue, amount)` nested under the next venue call.
fn authorize_pull(env: &Env, token: &Address, venue: &Address, amount: i128) {
    let me = env.current_contract_address();
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: symbol_short!("transfer"),
                args: (me, venue.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}

/// The least base that may be paid or received for something worth `worth`.
fn bounded(env: &Env, a: &ActiveMandate, worth: i128) -> i128 {
    let keep = BPS - (a.params.oracle_max_dev_bps as i128).min(BPS);
    mul_div_ceil(env, worth, keep, BPS).unwrap_or_else(|| fail(env, Error::Overflow))
}

/// Receipt atoms worth `amount` base atoms, rounded up and capped at the position.
fn receipts_for(env: &Env, venue: &Address, amount: i128, held: i128) -> i128 {
    let worth = value(env, venue, held);
    if amount >= worth {
        return held;
    }
    mul_div_ceil(env, amount, held, worth)
        .unwrap_or_else(|| fail(env, Error::Overflow))
        .min(held)
}

/// `ENTER` and `EXIT`. The caller has consumed the ticket and checked the venue's code hash.
pub(crate) fn execute(
    env: &Env,
    cfg: &Config,
    a: &ActiveMandate,
    rule: &PoolRule,
    ticket: &Ticket,
) -> i128 {
    if ticket.asset != cfg.asset {
        fail(env, Error::BadAsset);
    }
    let idle = amount_of(env, Key::Idle);
    if ticket.action == action::ENTER {
        enter(env, cfg, a, rule, ticket, idle)
    } else {
        let p =
            backed(env, &ticket.pool).unwrap_or_else(|| fail(env, Error::InsufficientLiquidity));
        if p.held == 0 {
            fail(env, Error::InsufficientLiquidity);
        }
        let sell = receipts_for(env, &ticket.pool, ticket.amount, p.held);
        let received = exit(env, cfg, a, &ticket.pool, p, sell, idle);
        if received < ticket.min_effect {
            fail(env, Error::MinEffect);
        }
        received
    }
}

fn enter(
    env: &Env,
    cfg: &Config,
    a: &ActiveMandate,
    rule: &PoolRule,
    ticket: &Ticket,
    idle: i128,
) -> i128 {
    let venue = &ticket.pool;
    // Tracked cash only, and none that is earmarked for an exit.
    if ticket.amount > unearmarked(env, idle, 0) {
        fail(env, Error::InsufficientLiquidity);
    }
    let mut p = open(env, cfg, venue);
    let receipt = token::Client::new(env, &p.receipt);
    let me = env.current_contract_address();
    let base_before = balance(env, &cfg.asset);
    let receipt_before = receipt.balance(&me);
    authorize_pull(env, &cfg.asset, venue, ticket.amount);
    VenueClient::new(env, venue).enter(&ticket.amount);
    let spent = sub(env, base_before, balance(env, &cfg.asset));
    let got = sub(env, receipt.balance(&me), receipt_before);
    if spent <= 0 || spent > ticket.amount || got <= 0 {
        fail(env, Error::TransferMismatch);
    }
    let effect = value(env, venue, got);
    if effect < ticket.min_effect {
        fail(env, Error::MinEffect);
    }
    if effect < bounded(env, a, spent) {
        fail(env, Error::Deviation);
    }
    p.held = add(env, p.held, got);
    put(env, &Key::Idle, &sub_balance(env, idle, spent));
    store(env, venue, &p);

    let v = valuation(env, cfg);
    let liquid = mul_div_ceil(env, v.nav, a.params.min_liquid_bps as i128, BPS)
        .unwrap_or_else(|| fail(env, Error::Overflow));
    if v.idle < add(env, liquid, v.reserved_exits) {
        fail(env, Error::LiquidReserve);
    }
    if value(env, venue, p.held) > floor(env, v.nav, rule.max_exposure_bps as i128, BPS) {
        fail(env, Error::Exposure);
    }
    effect
}

/// Sells up to `sell` receipts, applies the deviation bound at the price before the trade, and updates
/// tracked cash and receipts. Returns the base received.
fn exit(
    env: &Env,
    cfg: &Config,
    a: &ActiveMandate,
    venue: &Address,
    mut p: VenuePosition,
    sell: i128,
    idle: i128,
) -> i128 {
    if sell <= 0 {
        fail(env, Error::InsufficientLiquidity);
    }
    let worth = value(env, venue, sell);
    let receipt = token::Client::new(env, &p.receipt);
    let me = env.current_contract_address();
    let base_before = balance(env, &cfg.asset);
    let receipt_before = receipt.balance(&me);
    authorize_pull(env, &p.receipt, venue, sell);
    VenueClient::new(env, venue).exit(&sell);
    let sold = sub(env, receipt_before, receipt.balance(&me));
    let received = sub(env, balance(env, &cfg.asset), base_before);
    if sold <= 0 || sold > sell || received <= 0 {
        fail(env, Error::TransferMismatch);
    }
    if received < bounded(env, a, floor(env, worth, sold, sell)) {
        fail(env, Error::Deviation);
    }
    p.held = sub_balance(env, p.held, sold);
    put(env, &Key::Idle, &add(env, idle, received));
    store(env, venue, &p);
    received
}

/// The venue half of `unwind_for_exit`. Sells enough to raise `want` even at the worst price the deviation
/// bound allows (fees, slippage and rounding), limited by the position and by what the venue can pay now.
/// No agent, and no code-hash check: the venue gets no authority beyond the receipts being sold.
pub(crate) fn unwind(
    env: &Env,
    cfg: &Config,
    member: Address,
    venue: Address,
    idle: i128,
    want: i128,
) -> i128 {
    let p = backed(env, &venue).unwrap_or_else(|| fail(env, Error::UnknownPool));
    if p.held == 0 {
        fail(env, Error::InsufficientLiquidity);
    }
    let a = mandate(env, cfg);
    let keep = BPS - (a.params.oracle_max_dev_bps as i128).min(BPS);
    // With no bound on the price there is nothing to size against: sell what the venue can take.
    let target = if keep == 0 {
        i128::MAX
    } else {
        mul_div_ceil(env, want, BPS, keep).unwrap_or_else(|| fail(env, Error::Overflow))
    };
    let receipts = receipts_for(env, &venue, target, p.held);
    let sell = VenueClient::new(env, &venue)
        .max_exit(&receipts)
        .min(receipts);
    let received = exit(env, cfg, &a, &venue, p, sell, idle);
    Unwound {
        member,
        pool: venue,
        received,
    }
    .publish(env);
    received
}
