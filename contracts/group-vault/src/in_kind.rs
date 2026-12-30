//! `redeem_in_kind`: a member leaves with a pro rata slice of what the vault holds, so that no venue can
//! lock them in. No venue is called, nothing is priced, and no mandate, agent or oracle is read.
//!
//! - idle cash and Blend positions are paid in the base asset;
//! - venue positions are paid as their receipt tokens, sent straight to the member.
//!
//! Every slice is rounded down. A receipt that cannot be moved (frozen, hostile) is given up by naming it
//! in `forfeit`; nothing is then called on it and it stays with the remaining members.
//!
//! Known limit: a Blend pool that does not answer, or cannot pay the slice now, fails the whole call.

use soroban_sdk::{contractevent, contracttype, token, Address, Env, Vec};

use crate::blend::{self, PoolClient, Request, SCALAR_12};
use crate::venue::{self, VenuePosition};
use crate::{
    add, amount_of, balance, config, fail, floor, pools, sub, sub_balance, track, unearmarked,
    Error, Key,
};

/// A receipt token and an amount of it: the member's minimum in the call, what was paid in the result.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReceiptAmount {
    pub receipt: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InKind {
    pub base: i128,
    pub receipts: Vec<ReceiptAmount>,
}

#[contractevent]
pub struct RedeemedInKind {
    #[topic]
    pub member: Address,
    pub shares: i128,
    pub base: i128,
    pub receipts: Vec<ReceiptAmount>,
    pub forfeited: Vec<Address>,
}

/// What to withdraw from one Blend pool for `shares` of `total`, and what that must pay.
struct PoolSlice {
    pool: Address,
    requests: Vec<Request>,
    expected: i128,
}

/// Reads the pool's b tokens and rate. No price and no oracle. Fails while the vault owes anything there.
fn pool_slice(env: &Env, pool: Address, base: &Address, shares: i128, total: i128) -> PoolSlice {
    let client = PoolClient::new(env, &pool);
    let p = client.get_positions(&env.current_contract_address());
    if p.liabilities.values().iter().any(|v| v != 0) {
        fail(env, Error::HasDebt);
    }
    let r = client.get_reserve(base);
    let mut requests = Vec::new(env);
    let mut expected = 0i128;
    for (request_type, held) in [
        (blend::REQUEST_WITHDRAW, p.supply.get(r.config.index)),
        (
            blend::REQUEST_WITHDRAW_COLLATERAL,
            p.collateral.get(r.config.index),
        ),
    ] {
        // Sliced in b tokens: the pool rounds the burn up, and this way never past the member's share.
        let slice = floor(env, held.unwrap_or(0), shares, total);
        let pays = floor(env, slice, r.data.b_rate, SCALAR_12);
        if pays == 0 {
            continue;
        }
        requests.push_back(Request {
            request_type,
            address: base.clone(),
            // The last shares ask for one atom more, so the pool burns the whole position.
            amount: if shares == total {
                add(env, pays, 1)
            } else {
                pays
            },
        });
        expected = add(env, expected, pays);
    }
    PoolSlice {
        pool,
        requests,
        expected,
    }
}

/// `receipts` and `forfeit` together must name every open venue receipt exactly once.
fn require_exact_list(
    env: &Env,
    positions: &Vec<(Address, VenuePosition)>,
    receipts: &Vec<ReceiptAmount>,
    forfeit: &Vec<Address>,
) {
    if receipts.len() + forfeit.len() != positions.len() {
        fail(env, Error::BadReceiptList);
    }
    for (_, p) in positions.iter() {
        let named = receipts.iter().filter(|r| r.receipt == p.receipt).count()
            + forfeit.iter().filter(|r| *r == p.receipt).count();
        if named != 1 {
            fail(env, Error::BadReceiptList);
        }
    }
}

/// The caller has checked the member's signature.
pub(crate) fn redeem(
    env: &Env,
    member: Address,
    shares: i128,
    min_base: i128,
    receipts: Vec<ReceiptAmount>,
    forfeit: Vec<Address>,
) -> InKind {
    let cfg = config(env);
    if shares <= 0 {
        fail(env, Error::BadAmount);
    }
    let shares_key = Key::Shares(member.clone());
    let owned = amount_of(env, shares_key.clone());
    // Shares locked in an open request stay with that request.
    if shares > sub(env, owned, amount_of(env, Key::Locked(member.clone()))) {
        fail(env, Error::InsufficientShares);
    }
    let total = amount_of(env, Key::TotalShares);
    let positions = venue::positions(env);
    require_exact_list(env, &positions, &receipts, &forfeit);
    let mut slices: Vec<(Address, Vec<Request>, i128)> = Vec::new(env);
    for pool in pools(env).iter() {
        let s = pool_slice(env, pool, &cfg.asset, shares, total);
        slices.push_back((s.pool, s.requests, s.expected));
    }

    // Cash earmarked for another request is not shared out.
    let idle = amount_of(env, Key::Idle);
    let cash = floor(env, unearmarked(env, idle, 0), shares, total);
    put_shares(env, &shares_key, owned, total, shares);
    crate::put(env, &Key::Idle, &sub_balance(env, idle, cash));

    let me = env.current_contract_address();
    let mut base = cash;
    for (pool, requests, expected) in slices.iter() {
        if requests.is_empty() {
            continue;
        }
        let before = balance(env, &cfg.asset);
        blend::submit(env, &pool, requests, None);
        if sub(env, balance(env, &cfg.asset), before) != expected {
            fail(env, Error::TransferMismatch);
        }
        base = add(env, base, expected);
        track(env, &pool, blend::position(env, &pool, &cfg.asset).empty);
    }
    if base < min_base {
        fail(env, Error::MinOut);
    }
    if base > 0 {
        token::Client::new(env, &cfg.asset).transfer(&me, &member, &base);
    }

    let mut paid = Vec::new(env);
    let mut anything = base > 0;
    for (venue, mut p) in positions.iter() {
        let Some(want) = receipts.iter().find(|r| r.receipt == p.receipt) else {
            continue;
        };
        let t = token::Client::new(env, &p.receipt);
        // A clawed back balance is shared by everyone, not taken whole by those who leave first.
        let there = p.held.min(t.balance(&me));
        let amount = floor(env, there, shares, total);
        p.held = sub_balance(env, there, amount);
        venue::store(env, &venue, &p);
        let mut got = 0;
        if amount > 0 {
            let before = t.balance(&member);
            t.transfer(&me, &member, &amount);
            got = sub(env, t.balance(&member), before);
            anything = true;
        }
        // What arrived, not what was sent.
        if got < want.amount {
            fail(env, Error::MinOut);
        }
        paid.push_back(ReceiptAmount {
            receipt: p.receipt,
            amount: got,
        });
    }
    if !anything {
        fail(env, Error::NothingToPay);
    }
    RedeemedInKind {
        member,
        shares,
        base,
        receipts: paid.clone(),
        forfeited: forfeit,
    }
    .publish(env);
    InKind {
        base,
        receipts: paid,
    }
}

fn put_shares(env: &Env, key: &Key, owned: i128, total: i128, shares: i128) {
    crate::put(env, key, &sub_balance(env, owned, shares));
    crate::put(env, &Key::TotalShares, &sub_balance(env, total, shares));
}
