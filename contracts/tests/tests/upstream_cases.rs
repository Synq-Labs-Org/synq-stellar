//! LOCAL_UPSTREAM cases P04-T07, P06-T03, P06-T04, P08-T03 and P08-T06 against the real pool WASM.
//! Prices are fixtures (Blend's price-mock WASM). Third parties and world setup use `mock_all_auths`;
//! every call under test carries explicit entries (or none, for the permissionless `execute_redeem`).

use soroban_sdk::{
    testutils::Ledger,
    token::{StellarAssetClient, TokenClient},
    vec, Address,
};
use sync_common::{action, Lease, Ticket};
use sync_group_vault::blend::{PoolClient, Request};

use super::*;

/// A world whose mandate names two real pools.
fn upstream(opts: Opts) -> (H, Blend) {
    let mut h = world(opts);
    let b = blend(&h);
    h.pool = b.pool.clone();
    h.pool2 = b.pool2.clone();
    h.other_asset = b.xlm.clone();
    h.activate(&h.params(1));
    (h, b)
}

/// A third party acting on the pool directly (world setup, not under test).
fn third_party(
    h: &H,
    pool: &Address,
    who: &Address,
    request_type: u32,
    asset: &Address,
    amount: i128,
) {
    h.env.mock_all_auths();
    PoolClient::new(&h.env, pool).submit(
        who,
        who,
        who,
        &vec![
            &h.env,
            Request {
                request_type,
                address: asset.clone(),
                amount,
            },
        ],
    );
    h.env.set_auths(&[]);
}

fn mint(h: &H, asset: &Address, to: &Address, amount: i128) {
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, asset).mint(to, &amount);
    h.env.set_auths(&[]);
}

fn lease(h: &H, id: u64) -> Lease {
    h.a().lease(&id).unwrap()
}

/// Everything a rejected deposit must leave untouched.
fn holdings(h: &H, m: &Address) -> (i128, i128, i128, i128) {
    (
        h.balance(m),
        h.balance(&h.vault),
        h.v().shares(m),
        h.val().total_shares,
    )
}

// ---- P04-T07 ----

#[test]
fn upstream_p04_t07_expired_quote_is_rejected_with_a_real_position() {
    let (h, b) = upstream(Opts::default());
    let m = h.members[0].clone();
    h.deposit(&m, 100 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 50 * UNIT));
    assert_eq!(h.v().position(&b.pool).supply, 50 * UNIT);

    let q = h.quote();
    // Only the ledger age changes: shares and liabilities still match.
    h.env
        .ledger()
        .with_mut(|l| l.sequence_number += QUOTE_AGE + 1);
    assert_eq!(h.val().total_shares, q.total_shares);
    assert_eq!(h.val().debt, q.liabilities);
    let before = holdings(&h, &m);
    assert_eq!(
        code(h.try_deposit(&m, 10 * UNIT, 0, &h.key(), &h.hash(), &q)),
        309
    );
    assert_eq!(holdings(&h, &m), before);

    // The oldest accepted age.
    let q = h.quote();
    h.env.ledger().with_mut(|l| l.sequence_number += QUOTE_AGE);
    h.try_deposit(&m, 10 * UNIT, 0, &h.key(), &h.hash(), &q)
        .unwrap()
        .unwrap();
}

#[test]
fn upstream_p04_t07_liability_changed_by_real_interest_is_rejected() {
    let (h, b) = upstream(Opts {
        members: 1,
        debt_asset_is_base: Some(true),
        ..Opts::default()
    });
    let m = h.members[0].clone();
    h.deposit(&m, 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));

    let q = h.quote();
    assert_eq!(q.liabilities, 200 * UNIT);
    // Five ledgers of five seconds: inside the quote age, long enough for the pool to accrue.
    h.env.ledger().with_mut(|l| {
        l.sequence_number += QUOTE_AGE;
        l.timestamp += 25;
    });
    let now = h.val();
    assert!(now.debt > q.liabilities, "{} {}", now.debt, q.liabilities);
    assert_eq!(now.total_shares, q.total_shares);
    assert_eq!(h.v().position(&b.pool).debt, now.debt);
    // Within 10 bps of the live debt: accepted, and priced on the live NAV.
    let v = h.val();
    let shares = h
        .try_deposit(&m, 10 * UNIT, 0, &h.key(), &h.hash(), &q)
        .unwrap()
        .unwrap();
    assert_eq!(shares, 10 * UNIT * v.total_shares / v.nav);

    // Further off than the tolerance, either way: rejected, and nothing moves.
    let before = holdings(&h, &m);
    let tolerance = h.val().debt / 1_000 + 1;
    for delta in [-tolerance - 1, tolerance + 1] {
        let mut off = h.quote();
        off.liabilities += delta;
        assert_eq!(
            code(h.try_deposit(&m, 10 * UNIT, 0, &h.key(), &h.hash(), &off)),
            310
        );
        assert_eq!(holdings(&h, &m), before);
    }
}

// ---- P06-T03 ----

/// Two 60-unit tickets built from one view, run in the given order within one ledger. `refusal` is the
/// error of whichever runs second.
fn two_sixty(opts: Opts, reverse: bool, refusal: u32) {
    let (h, b) = upstream(opts);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    let a = h.ticket(root, action::SUPPLY, 60 * UNIT);
    let c = h.ticket(root, action::SUPPLY, 60 * UNIT);
    assert_ne!(a.nonce, c.nonce);
    let (first, second) = if reverse { (c, a) } else { (a, c) };
    let ledger = (h.env.ledger().sequence(), h.env.ledger().timestamp());
    let pool_cash = h.balance(&b.pool);
    let agent_cash = h.balance(&h.agent);

    let state = || {
        let l = lease(&h, root);
        let p = PoolClient::new(&h.env, &b.pool).get_positions(&h.vault);
        (
            (h.balance(&h.vault), h.balance(&b.pool), h.balance(&h.agent)),
            (h.val().idle, h.v().position(&b.pool).supply),
            p.supply.get(0).unwrap_or(0),
            (l.budget, l.spent, l.reserved),
        )
    };
    let after = (
        (940 * UNIT, pool_cash + 60 * UNIT, agent_cash),
        (940 * UNIT, 60 * UNIT),
        60 * UNIT,
        (h.opts.agent_budget, 60 * UNIT, 0),
    );

    assert_eq!(h.exec(&first), 60 * UNIT);
    assert_eq!(state(), after);
    assert_eq!(code(h.try_exec(&second)), refusal);
    assert_eq!(state(), after);
    assert_eq!(
        (h.env.ledger().sequence(), h.env.ledger().timestamp()),
        ledger
    );

    // The accepted nonce is spent; the refused one is not.
    assert_eq!(code(h.try_exec(&first)), 218);
    assert_eq!(code(h.try_exec(&second)), refusal);
    assert_eq!(state(), after);
    // Exactly 40 units of the cap remain: one atom more is refused, 40 is accepted on the refused nonce.
    let mut rest = second.clone();
    rest.amount = 40 * UNIT + 1;
    assert_eq!(code(h.try_exec(&rest)), refusal);
    rest.amount = 40 * UNIT;
    assert_eq!(h.exec(&rest), 40 * UNIT);
    assert_eq!(lease(&h, root).spent, 100 * UNIT);
    assert_eq!(h.balance(&h.vault), 900 * UNIT);
    assert_eq!(h.token().allowance(&h.vault, &b.pool), 0);
}

#[test]
fn upstream_p06_t03_lease_budget_accepts_one_of_two_in_either_order() {
    for reverse in [false, true] {
        two_sixty(
            Opts {
                agent_budget: 100 * UNIT,
                ..Opts::default()
            },
            reverse,
            211,
        );
    }
}

#[test]
fn upstream_p06_t03_period_cap_accepts_one_of_two_in_either_order() {
    for reverse in [false, true] {
        two_sixty(
            Opts {
                max_period_spend: 100 * UNIT,
                ..Opts::default()
            },
            reverse,
            222,
        );
    }
}

// ---- P06-T04 ----

/// Root, then a child narrower than it: SUPPLY only, first pool only, 50 per action, budget 100.
fn parent_and_child() -> (H, Blend, u64, u64) {
    let (h, b) = upstream(Opts::default());
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    let exp = lease(&h, root).expires_at - 10;
    let child = h
        .try_child(
            &h.agent,
            root,
            &h.outsider,
            action::SUPPLY,
            &vec![&h.env, b.pool.clone()],
            50 * UNIT,
            100 * UNIT,
            exp,
        )
        .unwrap()
        .unwrap();
    (h, b, root, child)
}

/// The dimensions of an `open_child` request.
struct Child {
    actions: u32,
    pools: std::vec::Vec<Address>,
    max: i128,
    budget: i128,
    expires: u64,
}

/// `open_child` under `parent`, signed by its holder: narrower in every dimension unless `edit` says
/// otherwise.
fn grandchild(
    h: &H,
    parent: u64,
    edit: impl FnOnce(&mut Child),
) -> Result<Result<u64, soroban_sdk::Error>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>> {
    let p = lease(h, parent);
    let mut c = Child {
        actions: action::SUPPLY,
        pools: std::vec![h.pool.clone()],
        max: UNIT,
        budget: UNIT,
        expires: p.expires_at - 1,
    };
    edit(&mut c);
    let mut pools = soroban_sdk::Vec::new(&h.env);
    for pool in c.pools {
        pools.push_back(pool);
    }
    h.try_child(
        &p.holder,
        parent,
        &h.members[2],
        c.actions,
        &pools,
        c.max,
        c.budget,
        c.expires,
    )
}

fn refused_without_change(h: &H, parent: u64, error: u32, edit: impl FnOnce(&mut Child)) {
    let before = lease(h, parent);
    assert_eq!(code(grandchild(h, parent, edit)), error);
    assert_eq!(lease(h, parent), before);
}

#[test]
fn upstream_p06_t04_broader_action_is_refused() {
    let (h, _, _, c) = parent_and_child();
    refused_without_change(&h, c, 210, |c| {
        c.actions = action::SUPPLY | action::WITHDRAW
    });
    refused_without_change(&h, c, 210, |c| c.actions = action::SUPPLY_COLLATERAL);
    grandchild(&h, c, |_| {}).unwrap().unwrap();
}

#[test]
fn upstream_p06_t04_broader_pool_is_refused() {
    let (h, b, _, c) = parent_and_child();
    refused_without_change(&h, c, 210, |c| c.pools.push(b.pool2.clone()));
    refused_without_change(&h, c, 210, |c| c.pools = std::vec![b.pool2.clone()]);
    grandchild(&h, c, |_| {}).unwrap().unwrap();
}

#[test]
fn upstream_p06_t04_broader_amount_is_refused() {
    let (h, _, _, c) = parent_and_child();
    refused_without_change(&h, c, 210, |c| c.max = 50 * UNIT + 1);
    grandchild(&h, c, |c| c.max = 50 * UNIT).unwrap().unwrap();
}

#[test]
fn upstream_p06_t04_broader_budget_is_refused() {
    let (h, _, _, c) = parent_and_child();
    refused_without_change(&h, c, 211, |c| c.budget = 100 * UNIT + 1);
    // Also after the parent has spent part of its budget in the real pool.
    let mut t = h.ticket(c, action::SUPPLY, 30 * UNIT);
    t.agent = h.outsider.clone();
    h.exec(&t);
    refused_without_change(&h, c, 211, |c| c.budget = 70 * UNIT + 1);
    grandchild(&h, c, |c| c.budget = 70 * UNIT)
        .unwrap()
        .unwrap();
}

#[test]
fn upstream_p06_t04_broader_expiry_is_refused() {
    let (h, _, root, c) = parent_and_child();
    let parent_expiry = lease(&h, c).expires_at;
    assert!(parent_expiry < lease(&h, root).expires_at);
    refused_without_change(&h, c, 210, |c| c.expires = parent_expiry + 1);
    grandchild(&h, c, |c| c.expires = parent_expiry)
        .unwrap()
        .unwrap();
}

/// A lease has no asset field: the asset is fixed by the mandate, so a child cannot be given one. What can
/// be attempted is a child ticket naming another asset that the real pool does list.
#[test]
fn upstream_p06_t04_child_cannot_use_another_asset() {
    let (h, b, root, c) = parent_and_child();
    assert!(PoolClient::new(&h.env, &b.pool)
        .get_reserve_list()
        .contains(&b.xlm));
    // Give the vault the other token, so a shortage of it is not what stops the call.
    mint(&h, &b.xlm, &h.vault, 100 * UNIT);
    let before = (lease(&h, c), lease(&h, root), h.balance(&h.vault));
    let mut t = h.ticket(c, action::SUPPLY, 10 * UNIT);
    t.agent = h.outsider.clone();
    t.asset = b.xlm.clone();
    assert_eq!(code(h.try_exec(&t)), 330);
    assert_eq!((lease(&h, c), lease(&h, root), h.balance(&h.vault)), before);
}

#[test]
fn upstream_p06_t04_narrower_child_works_against_the_real_pool() {
    let (h, b, root, c) = parent_and_child();
    let ticket = |act, amount| {
        let mut t: Ticket = h.ticket(c, act, amount);
        t.agent = h.outsider.clone();
        t
    };
    assert_eq!(h.exec(&ticket(action::SUPPLY, 40 * UNIT)), 40 * UNIT);
    assert_eq!(h.v().position(&b.pool).supply, 40 * UNIT);
    assert_eq!(h.balance(&h.vault), 960 * UNIT);
    assert_eq!(lease(&h, c).spent, 40 * UNIT);
    assert_eq!(lease(&h, root).reserved, 100 * UNIT);

    // The same limits bind at execution.
    assert_eq!(code(h.try_exec(&ticket(action::WITHDRAW, UNIT))), 219);
    let mut t = ticket(action::SUPPLY, UNIT);
    t.pool = b.pool2.clone();
    assert_eq!(code(h.try_exec(&t)), 220);
    assert_eq!(
        code(h.try_exec(&ticket(action::SUPPLY, 50 * UNIT + 1))),
        221
    );
    h.exec(&ticket(action::SUPPLY, 50 * UNIT));
    assert_eq!(
        code(h.try_exec(&ticket(action::SUPPLY, 10 * UNIT + 1))),
        211
    );
    h.advance(lease(&h, c).expires_at - h.env.ledger().timestamp());
    assert_eq!(code(h.try_exec(&ticket(action::SUPPLY, UNIT))), 208);
}

// ---- P08-T03 ----

#[test]
fn upstream_p08_t03_illiquid_exit_stays_pending_and_completes_later() {
    let (h, b, _) = near_full_pool(500 * UNIT, 300 * UNIT);
    let m = h.members[0].clone();
    let shares = 600 * UNIT;
    let id = h.request(&m, shares);
    let request = h.v().request(&id).unwrap();
    let cash = h.balance(&m);
    let total = h.val().total_shares;
    let pending = |h: &H| {
        assert_eq!(h.balance(&m), cash, "no payout");
        assert_eq!(h.v().shares(&m), shares);
        assert_eq!(h.v().locked(&m), shares);
        assert_eq!(h.val().total_shares, total);
        // Only the earmark may change while the request is pending.
        let mut stored = h.v().request(&id).unwrap();
        stored.earmarked = 0;
        assert_eq!(stored, request);
    };
    let try_redeem = || {
        h.no_auth();
        h.v().try_execute_redeem(&id)
    };
    assert_eq!(code(try_redeem()), 325);
    pending(&h);

    // Unwinding takes only what the pool can pay, which is not enough.
    let claim = |h: &H| shares * h.val().nav / h.val().total_shares;
    let idle = h.val().idle;
    let held = h.v().position(&b.pool);
    let got = h.try_unwind(&m, id, &b.pool).unwrap().unwrap();
    assert!(got > 0 && idle + got < claim(&h));
    let left = h.v().position(&b.pool);
    let taken = held.supply + held.collateral - left.supply - left.collateral;
    assert!((taken - got).abs() <= 2, "{taken} {got}");
    assert_eq!(h.val().idle, idle + got);
    assert_eq!(code(try_redeem()), 325);
    pending(&h);

    // Liquidity returns: the third-party borrower repays in full (any excess is refunded).
    let borrower = b.borrower.clone().unwrap();
    mint(&h, &h.asset, &borrower, 100 * UNIT);
    third_party(&h, &b.pool, &borrower, 5, &h.asset, 850 * UNIT);
    pending(&h);

    // Cash already earmarked and free, so the unwind takes the rest of the claim and its buffer.
    let lack = buffered(claim(&h)) - h.val().idle;
    assert_eq!(h.try_unwind(&m, id, &b.pool).unwrap().unwrap(), lack);
    let v = h.val();
    let due = claim(&h);
    assert!(due >= shares, "interest was earned: {due}");
    let paid = try_redeem().unwrap().unwrap();
    assert_eq!(paid, due);
    assert_eq!(h.balance(&m), cash + paid);
    assert_eq!((h.v().shares(&m), h.v().locked(&m)), (0, 0));
    assert_eq!(h.v().request(&id), None);
    assert_eq!(h.val().total_shares, total - shares);
    assert_eq!(h.val().idle, v.idle - paid);
    assert_eq!(code(try_redeem()), 322);
}

// ---- P08-T06 ----

/// The vault holds 100 supplied, 500 as collateral and owes 200 of the second asset. Health is
/// 0.9 * 0.9 * 500 / 200 = 2.025 at equal prices; the floor is 1.5.
fn indebted() -> (H, Blend, u64) {
    let (h, b) = upstream(Opts {
        members: 1,
        debt_asset_is_base: Some(false),
        min_liquid_bps: 0,
        ..Opts::default()
    });
    let lender = Address::generate(&h.env);
    mint(&h, &b.xlm, &lender, 10_000 * UNIT);
    third_party(&h, &b.pool, &lender, 0, &b.xlm, 10_000 * UNIT);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 100 * UNIT));
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));
    (h, b, root)
}

fn set_prices(h: &H, b: &Blend, base: i128, other: i128) {
    h.env.mock_all_auths();
    oracle::Client::new(&h.env, &b.oracle)
        .set_price(&vec![&h.env, base, other], &h.env.ledger().timestamp());
    h.env.set_auths(&[]);
}

/// Debt in the second asset, from the pool's own records, rounded up.
fn owed(h: &H, b: &Blend) -> i128 {
    let p = PoolClient::new(&h.env, &b.pool);
    let r = p.get_reserve(&b.xlm);
    let d = p.get_positions(&h.vault).liabilities.get(r.config.index);
    (d.unwrap_or(0) * r.data.d_rate + 999_999_999_999) / 1_000_000_000_000
}

fn borrow_refused(h: &H, b: &Blend, root: u64, error: u32) {
    let before = (owed(h, b), lease(h, root).spent);
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::BORROW, UNIT))),
        error
    );
    assert_eq!((owed(h, b), lease(h, root).spent), before);
}

/// Repays `amount`: the debt falls, no more than `amount` leaves the vault, no budget is used.
fn bounded_repay(h: &H, b: &Blend, root: u64, amount: i128) {
    let xlm = TokenClient::new(&h.env, &b.xlm);
    let (debt, cash, spent) = (owed(h, b), xlm.balance(&h.vault), lease(h, root).spent);
    let reduced = h.exec(&h.ticket(root, action::REPAY, amount));
    assert_eq!(reduced, debt - owed(h, b));
    assert!(reduced > 0 && reduced <= amount);
    assert_eq!(cash - xlm.balance(&h.vault), amount);
    assert_eq!(lease(h, root).spent, spent);
    assert_eq!(xlm.allowance(&h.vault, &b.pool), 0);
}

/// Plain supply is not collateral, so withdrawing it cannot change health.
fn supply_withdraw(h: &H, b: &Blend, root: u64) {
    let before = h.v().position(&b.pool).collateral;
    let cash = h.balance(&h.vault);
    let got = h.exec(&h.ticket(root, action::WITHDRAW, 40 * UNIT));
    assert_eq!(got, 40 * UNIT);
    assert_eq!(h.balance(&h.vault), cash + got);
    assert_eq!(h.v().position(&b.pool).collateral, before);
}

#[test]
fn upstream_p08_t06_stale_price_denies_borrow_but_allows_risk_reduction() {
    let (h, b, root) = indebted();
    // Older than the mandate's 3600 s, still fresh enough for the pool itself (24 h).
    h.advance(3_601);
    borrow_refused(&h, &b, root, 338);
    bounded_repay(&h, &b, root, 50 * UNIT);
    supply_withdraw(&h, &b, root);
    // Health cannot be shown on a stale price, so collateral stays.
    let held = h.v().position(&b.pool).collateral;
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::WITHDRAW_COLLATERAL, UNIT))),
        338
    );
    assert_eq!(h.v().position(&b.pool).collateral, held);

    // Control: with a fresh price the same borrow and collateral withdrawal pass.
    set_prices(&h, &b, UNIT, UNIT);
    h.exec(&h.ticket(root, action::BORROW, UNIT));
    h.exec(&h.ticket(root, action::WITHDRAW_COLLATERAL, UNIT));
}

#[test]
fn upstream_p08_t06_low_health_denies_borrow_but_allows_risk_reduction() {
    let (h, b, root) = indebted();
    // The debt asset rises 60%: health falls to about 1.27, above the pool's 1.0 and below 1.5.
    set_prices(&h, &b, UNIT, 16 * UNIT / 10);
    borrow_refused(&h, &b, root, 337);
    bounded_repay(&h, &b, root, 10 * UNIT);
    borrow_refused(&h, &b, root, 337);
    supply_withdraw(&h, &b, root);
    let held = h.v().position(&b.pool).collateral;
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::WITHDRAW_COLLATERAL, UNIT))),
        337
    );
    assert_eq!(h.v().position(&b.pool).collateral, held);
    // Repay is bounded by the per-action limit.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::REPAY, h.opts.max_action + 1))),
        221
    );

    // After repaying back above the floor, a collateral withdrawal that keeps it is permitted:
    // about 90 owed * 1.6 needs 267 of the 500.
    bounded_repay(&h, &b, root, 100 * UNIT);
    h.exec(&h.ticket(root, action::WITHDRAW_COLLATERAL, 200 * UNIT));
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::WITHDRAW_COLLATERAL, 100 * UNIT))),
        337
    );
}
