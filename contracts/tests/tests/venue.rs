//! Venue positions (`docs/architecture/VENUES.md`). LOCAL_UNIT: `FixtureVenue` is a double.

use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, vec, Address, IntoVal, Vec};
use sync_common::{action, PoolRule};
use sync_tests::venue_fixture::*;
use sync_tests::*;

struct V {
    h: H,
    venue: Address,
    venue2: Address,
    root: u64,
}

fn client<'a>(h: &H, venue: &Address) -> FixtureVenueClient<'a> {
    FixtureVenueClient::new(&h.env, venue)
}

/// Activates a mandate version whose rules are exactly `pools`.
fn mandate_with(h: &H, version: u32, pools: &[Address]) {
    let mut sorted = pools.to_vec();
    sorted.sort();
    let mut p = h.params(version);
    let mut rules = Vec::new(&h.env);
    for pool in sorted {
        rules.push_back(PoolRule {
            wasm_hash: h.wasm_hash(&pool),
            pool,
            max_exposure_bps: h.opts.max_exposure_bps,
        });
    }
    p.pools = rules;
    h.activate(&p);
}

/// Two venues and the two Blend doubles in the mandate; 600 + 400 deposited.
fn funded(opts: Opts) -> V {
    let h = H::with(Opts {
        activate: false,
        ..opts
    });
    let venue = deploy(&h.env, &h.vault, &h.asset);
    let venue2 = deploy(&h.env, &h.vault, &h.asset);
    mandate_with(
        &h,
        1,
        &[
            h.pool.clone(),
            h.pool2.clone(),
            venue.clone(),
            venue2.clone(),
        ],
    );
    h.deposit(&h.members[0], 600 * UNIT);
    h.deposit(&h.members[1], 400 * UNIT);
    let root = h.open_root();
    V {
        h,
        venue,
        venue2,
        root,
    }
}

fn new() -> V {
    funded(Opts::default())
}

impl V {
    fn c(&self) -> FixtureVenueClient<'_> {
        client(&self.h, &self.venue)
    }
    fn receipt(&self) -> Address {
        self.c().receipt()
    }
    fn receipts(&self, who: &Address) -> i128 {
        soroban_sdk::token::TokenClient::new(&self.h.env, &self.receipt()).balance(who)
    }
    fn held(&self) -> i128 {
        self.h.v().venue_position(&self.venue).map_or(0, |p| p.held)
    }
    fn ticket(&self, act: u32, amount: i128) -> sync_common::Ticket {
        let mut t = self.h.ticket(self.root, act, amount);
        t.pool = self.venue.clone();
        t
    }
    fn enter(&self, amount: i128) -> i128 {
        self.h.exec(&self.ticket(action::ENTER, amount))
    }
    fn try_code(&self, act: u32, amount: i128) -> u32 {
        code(self.h.try_exec(&self.ticket(act, amount)))
    }
    fn set(&self, f: impl FnOnce(&mut Behaviour)) {
        let mut b = Behaviour::honest();
        f(&mut b);
        self.c().set_behaviour(&b);
    }
    /// Sets the price and backs any gain with newly minted base.
    fn price(&self, num: i128, den: i128) {
        self.c().set_price(&(ONE * num / den));
        self.h.env.mock_all_auths();
        StellarAssetClient::new(&self.h.env, &self.h.asset)
            .mint(&self.c().reserve(), &(10_000 * UNIT));
        self.h.env.set_auths(&[]);
    }
    fn mint_receipts(&self, to: &Address, amount: i128) {
        self.h.env.mock_all_auths();
        StellarAssetClient::new(&self.h.env, &self.receipt()).mint(to, &amount);
        self.h.env.set_auths(&[]);
    }
    /// No allowance, and the venue holds nothing.
    fn clean(&self) {
        let h = &self.h;
        let r = soroban_sdk::token::TokenClient::new(&h.env, &self.receipt());
        assert_eq!(h.token().allowance(&h.vault, &self.venue), 0);
        assert_eq!(r.allowance(&h.vault, &self.venue), 0);
        assert_eq!(h.balance(&self.venue), 0);
        assert_eq!(r.balance(&self.venue), 0);
    }
    fn state(&self) -> (i128, i128, i128, i128) {
        (
            self.h.val().idle,
            self.held(),
            self.h.balance(&self.h.vault),
            self.receipts(&self.h.vault),
        )
    }
}

fn is_failure<T, C>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> bool {
    !matches!(r, Ok(Ok(_)))
}

/// What a venue unwind raises for `lack` at a fair price under the 500 bps bound.
fn raised(lack: i128) -> i128 {
    (lack * 10_000 + 9_499) / 9_500
}

#[test]
fn venue_enter_and_exit_accounting() {
    let v = new();
    v.price(5, 4);
    assert_eq!(v.enter(500 * UNIT), 500 * UNIT);
    assert_eq!(v.held(), 400 * UNIT);
    assert_eq!(v.receipts(&v.h.vault), 400 * UNIT);
    assert_eq!(
        v.h.v().venue_position(&v.venue).unwrap().receipt,
        v.receipt()
    );
    let val = v.h.val();
    assert_eq!(
        (val.idle, val.positions, val.nav),
        (500 * UNIT, 500 * UNIT, 1_000 * UNIT)
    );
    v.clean();
    // 250 base is 200 receipts.
    assert_eq!(v.h.exec(&v.ticket(action::EXIT, 250 * UNIT)), 250 * UNIT);
    assert_eq!(v.held(), 200 * UNIT);
    assert_eq!(v.h.val().idle, 750 * UNIT);
    // Receipts are rounded up, so at least the asked amount comes back.
    v.price(3, 1);
    let got = v.h.exec(&v.ticket(action::EXIT, 100));
    assert_eq!((got, v.held()), (102, 200 * UNIT - 34));
    // Asking for more than the position sells the position, and forgets it.
    v.h.exec(&v.ticket(action::EXIT, 1_000 * UNIT));
    assert!(v.h.v().venue_position(&v.venue).is_none());
    assert_eq!(v.h.val().positions, 0);
    assert_eq!(v.h.val().nav, v.h.balance(&v.h.vault));
    assert_eq!(v.try_code(action::EXIT, UNIT), 325);
    v.clean();
}

#[test]
fn venue_unused_input_is_returned_and_only_the_spent_part_is_counted() {
    let v = new();
    v.set(|b| b.refund_bps = 2_500);
    assert_eq!(v.enter(400 * UNIT), 300 * UNIT);
    assert_eq!((v.h.val().idle, v.held()), (700 * UNIT, 300 * UNIT));
    assert_eq!(v.h.exec(&v.ticket(action::EXIT, 200 * UNIT)), 150 * UNIT);
    assert_eq!((v.h.val().idle, v.held()), (850 * UNIT, 150 * UNIT));
    assert_eq!(v.h.balance(&v.h.vault), 850 * UNIT);
    v.clean();
}

#[test]
fn venue_min_effect() {
    let v = new();
    let mut t = v.ticket(action::ENTER, 100 * UNIT);
    t.min_effect = 100 * UNIT + 1;
    assert_eq!(code(v.h.try_exec(&t)), 332);
    v.enter(100 * UNIT);
    let mut t = v.ticket(action::EXIT, 100 * UNIT);
    t.min_effect = 100 * UNIT + 1;
    assert_eq!(code(v.h.try_exec(&t)), 332);
    assert_eq!(v.held(), 100 * UNIT);
}

#[test]
fn venue_deviation_bound_holds_when_the_agent_passes_no_minimum() {
    // The mandate allows 500 bps.
    let v = new();
    let before = v.state();
    v.set(|b| b.deliver_bps = 9_499);
    assert_eq!(v.try_code(action::ENTER, 100 * UNIT), 353);
    assert_eq!(v.state(), before);
    v.set(|b| b.deliver_bps = 9_500);
    assert_eq!(v.enter(100 * UNIT), 95 * UNIT);
    let before = v.state();
    v.set(|b| b.deliver_bps = 9_499);
    assert_eq!(v.try_code(action::EXIT, 50 * UNIT), 353);
    assert_eq!(v.state(), before);
    v.set(|b| b.deliver_bps = 9_500);
    v.h.exec(&v.ticket(action::EXIT, 50 * UNIT));
}

#[test]
fn venue_return_value_is_ignored() {
    let v = new();
    v.set(|b| b.lie = 1_000_000 * UNIT);
    assert_eq!(v.enter(100 * UNIT), 100 * UNIT);
    assert_eq!(v.h.val().nav, 1_000 * UNIT);
    assert_eq!(v.h.exec(&v.ticket(action::EXIT, 40 * UNIT)), 40 * UNIT);
    assert_eq!(v.h.val().idle, 940 * UNIT);
}

#[test]
fn venue_that_keeps_funds_or_pulls_more_gets_nothing() {
    let v = new();
    let before = v.state();
    v.set(|b| b.deliver_bps = 0);
    assert_eq!(v.try_code(action::ENTER, 100 * UNIT), 314);
    // Takes nothing but hands out receipts, or returns everything and keeps the receipts.
    v.set(|b| {
        b.refund_bps = 10_000;
        b.gift = UNIT;
    });
    assert_eq!(v.try_code(action::ENTER, 100 * UNIT), 314);
    v.set(|b| b.pull_extra = 1);
    assert_auth_failure(v.h.try_exec(&v.ticket(action::ENTER, 100 * UNIT)));
    assert_eq!(v.state(), before);
    v.set(|_| {});
    v.enter(100 * UNIT);
    let before = v.state();
    v.set(|b| b.deliver_bps = 0);
    assert_eq!(v.try_code(action::EXIT, 50 * UNIT), 314);
    v.set(|b| {
        b.refund_bps = 10_000;
        b.gift = 50 * UNIT;
    });
    assert_eq!(v.try_code(action::EXIT, 50 * UNIT), 314);
    v.set(|b| b.pull_extra = 1);
    assert_auth_failure(v.h.try_exec(&v.ticket(action::EXIT, 50 * UNIT)));
    assert_eq!(v.state(), before);
    v.clean();
}

#[test]
fn venue_cannot_re_enter_the_vault() {
    let v = new();
    v.enter(100 * UNIT);
    let id = v.h.request(&v.h.members[0], UNIT);
    v.set(|b| {
        b.reenter = REENTER_TRADE_CAUGHT;
        b.reenter_request = id;
    });
    v.enter(100 * UNIT);
    v.h.exec(&v.ticket(action::EXIT, 100 * UNIT));
    assert_eq!(v.c().refused(), 4);
    assert!(v.h.v().request(&id).is_some());
    let before = v.state();
    v.set(|b| {
        b.reenter = REENTER_TRADE;
        b.reenter_request = id;
    });
    assert!(is_failure(
        v.h.try_exec(&v.ticket(action::ENTER, 100 * UNIT))
    ));
    assert!(is_failure(v.h.try_exec(&v.ticket(action::EXIT, UNIT))));
    v.set(|b| {
        b.reenter = REENTER_VALUE;
        b.reenter_request = id;
    });
    assert!(is_failure(v.h.v().try_valuation()));
    v.set(|_| {});
    assert_eq!(v.state(), before);
}

#[test]
fn venue_that_cannot_price_blocks_nav_and_with_it_every_exit() {
    let v = new();
    v.enter(100 * UNIT);
    let m = v.h.members[0].clone();
    let id = v.h.request(&m, 10 * UNIT);
    let q = v.h.quote();
    for negative in [false, true] {
        v.set(|b| {
            b.panic_value = !negative;
            b.negative_value = negative;
        });
        assert!(is_failure(v.h.v().try_valuation()));
        assert!(is_failure(v.h.try_deposit(
            &m,
            UNIT,
            0,
            &v.h.key(),
            &v.h.hash(),
            &q
        )));
        // 900 idle, and still a 10 unit exit is refused (the open finding M8).
        v.h.no_auth();
        assert!(is_failure(v.h.v().try_execute_redeem(&id)));
        assert!(is_failure(v.h.try_unwind(&m, id, &v.venue)));
    }
    v.set(|b| b.negative_value = true);
    assert_eq!(code(v.h.v().try_valuation()), 352);
    v.set(|_| {});
    assert_eq!(v.h.redeem(id), 10 * UNIT);
}

#[test]
fn venue_code_hash_must_match_the_rule() {
    let v = new();
    v.enter(100 * UNIT);
    let mut p = v.h.params(2);
    p.pools = vec![
        &v.h.env,
        PoolRule {
            pool: v.venue.clone(),
            wasm_hash: soroban_sdk::BytesN::from_array(&v.h.env, &[5; 32]),
            max_exposure_bps: 9_000,
        },
    ];
    v.h.activate(&p);
    let root = v.h.open_root();
    for act in [action::ENTER, action::EXIT] {
        let mut t = v.h.ticket(root, act, UNIT);
        t.pool = v.venue.clone();
        assert_eq!(code(v.h.try_exec(&t)), 329);
    }
    // Members are not trapped by it.
    let id = v.h.request(&v.h.members[0], 600 * UNIT);
    v.h.env.cost_estimate().budget().reset_unlimited();
    assert_eq!(code(v.h.try_unwind(&v.h.members[0], id, &v.venue)), 327);
    let id2 = v.h.request(&v.h.members[1], 400 * UNIT);
    v.h.redeem(id2);
    v.h.try_unwind(&v.h.members[0], id, &v.venue)
        .unwrap()
        .unwrap();
    assert_eq!(v.h.redeem(id), 600 * UNIT);
}

#[test]
fn venue_nav_and_shares_are_fair_to_a_second_depositor() {
    let v = new();
    v.enter(500 * UNIT);
    v.price(11, 10);
    assert_eq!(v.h.val().nav, 1_050 * UNIT);
    let m = v.h.members[2].clone();
    // New shares count the 550 in the venue 5% higher: 1,050 + 27.5.
    let paid = 10_775 * UNIT / 10;
    let shares = v.h.deposit(&m, paid);
    assert_eq!(shares, 1_000 * UNIT);
    assert_eq!(v.h.val().nav, 1_050 * UNIT + paid);
    // A later loss hits both halves equally.
    v.price(9, 10);
    let nav = 950 * UNIT + paid;
    assert_eq!(v.h.val().nav, nav);
    let id = v.h.request(&m, shares);
    assert_eq!(v.h.redeem(id), nav / 2);
    assert_eq!(v.h.val().nav, nav / 2);
}

#[test]
fn venue_donations_of_base_and_receipt_are_ignored() {
    let v = new();
    v.enter(300 * UNIT);
    let before = v.h.val();
    v.h.donate(&v.h.outsider, &v.h.vault, 50 * UNIT);
    v.h.donate(&v.h.outsider, &v.venue, 7 * UNIT);
    v.mint_receipts(&v.h.vault, 40 * UNIT);
    v.mint_receipts(&v.venue, 3 * UNIT);
    assert_eq!(v.h.val(), before);
    // Donated cash is not spendable and donated receipts are not sold.
    assert_eq!(v.try_code(action::ENTER, 700 * UNIT + 1), 325);
    v.enter(100 * UNIT);
    assert_eq!(v.held(), 400 * UNIT);
    v.h.exec(&v.ticket(action::EXIT, 1_000 * UNIT));
    assert_eq!((v.held(), v.receipts(&v.h.vault)), (0, 40 * UNIT));
    assert_eq!((v.h.val().idle, v.h.val().nav), (before.nav, before.nav));
    assert_eq!(v.h.balance(&v.venue), 7 * UNIT);
    assert_eq!(v.receipts(&v.venue), 3 * UNIT);
}

#[test]
fn venue_exposure_reserve_and_budget() {
    let v = funded(Opts {
        max_exposure_bps: 5_000,
        agent_budget: 1_000 * UNIT,
        ..Opts::default()
    });
    assert_eq!(v.try_code(action::ENTER, 501 * UNIT), 334);
    assert_eq!(v.h.a().lease(&v.root).unwrap().spent, 0);
    v.enter(500 * UNIT);
    // 10% of NAV must stay liquid.
    let mut t = v.ticket(action::ENTER, 401 * UNIT);
    t.pool = v.venue2.clone();
    assert_eq!(code(v.h.try_exec(&t)), 333);
    // Pending exits are reserved on top.
    let id = v.h.request(&v.h.members[0], 300 * UNIT);
    let mut t = v.ticket(action::ENTER, 101 * UNIT);
    t.pool = v.venue2.clone();
    assert_eq!(code(v.h.try_exec(&t)), 333);
    v.h.cancel(&v.h.members[0], id);
    assert_eq!(v.h.a().lease(&v.root).unwrap().spent, 500 * UNIT);
    // EXIT consumes no budget.
    v.h.exec(&v.ticket(action::EXIT, 500 * UNIT));
    assert_eq!(v.h.a().lease(&v.root).unwrap().spent, 500 * UNIT);
    assert_eq!(v.try_code(action::ENTER, 501 * UNIT), 211);
    v.enter(500 * UNIT);
}

#[test]
fn venue_enter_consumes_the_period_cap() {
    let v = funded(Opts {
        max_period_spend: 100 * UNIT,
        ..Opts::default()
    });
    v.enter(100 * UNIT);
    assert_eq!(v.try_code(action::ENTER, UNIT), 222);
    v.h.exec(&v.ticket(action::EXIT, 100 * UNIT));
}

#[test]
fn venue_child_lease_masks() {
    let v = new();
    let h = &v.h;
    let pools = vec![&h.env, v.venue.clone()];
    let expiry = h.a().lease(&v.root).unwrap().expires_at;
    let child = |actions: u32| {
        let holder = Address::generate(&h.env);
        let id = h
            .try_child(
                &h.agent,
                v.root,
                &holder,
                actions,
                &pools,
                100 * UNIT,
                50 * UNIT,
                expiry,
            )
            .unwrap()
            .unwrap();
        (holder, id)
    };
    let exec = |who: &Address, lease: u64, act: u32| {
        let mut t = v.ticket(act, 10 * UNIT);
        t.agent = who.clone();
        t.lease = lease;
        h.try_exec(&t)
    };
    let (enter_only, e) = child(action::ENTER);
    let (exit_only, x) = child(action::EXIT);
    let (supply_only, s) = child(action::SUPPLY);
    exec(&enter_only, e, action::ENTER).unwrap().unwrap();
    assert_eq!(code(exec(&enter_only, e, action::EXIT)), 219);
    assert_eq!(code(exec(&exit_only, x, action::ENTER)), 219);
    assert_eq!(code(exec(&supply_only, s, action::ENTER)), 219);
    exec(&exit_only, x, action::EXIT).unwrap().unwrap();
    // A child cannot widen its parent's mask.
    let grand = Address::generate(&h.env);
    assert_eq!(
        code(h.try_child(
            &enter_only,
            e,
            &grand,
            action::ENTER | action::EXIT,
            &pools,
            UNIT,
            0,
            expiry
        )),
        210
    );
}

#[test]
fn venue_actions_and_blend_actions_do_not_cross() {
    let v = new();
    let mut t = v.ticket(action::ENTER, UNIT);
    t.pool = v.h.pool.clone();
    assert_eq!(code(v.h.try_exec(&t)), 350);
    t = v.ticket(action::EXIT, UNIT);
    t.pool = v.h.pool.clone();
    assert_eq!(code(v.h.try_exec(&t)), 325);
    for held in [false, true] {
        if held {
            v.enter(100 * UNIT);
        }
        let before = v.state();
        for act in [
            action::SUPPLY,
            action::SUPPLY_COLLATERAL,
            action::WITHDRAW,
            action::WITHDRAW_COLLATERAL,
        ] {
            assert!(is_failure(v.h.try_exec(&v.ticket(act, UNIT))));
        }
        assert_eq!(v.state(), before);
    }
    let mut t = v.ticket(action::ENTER, UNIT);
    t.asset = v.h.other_asset.clone();
    assert_eq!(code(v.h.try_exec(&t)), 330);
}

#[test]
fn venue_receipts_must_be_distinct_and_not_the_base() {
    let v = new();
    v.enter(100 * UNIT);
    client(&v.h, &v.venue2).set_receipt(&v.receipt());
    let mut t = v.ticket(action::ENTER, UNIT);
    t.pool = v.venue2.clone();
    assert_eq!(code(v.h.try_exec(&t)), 351);
    client(&v.h, &v.venue2).set_receipt(&v.h.asset);
    let mut t = v.ticket(action::ENTER, UNIT);
    t.pool = v.venue2.clone();
    assert_eq!(code(v.h.try_exec(&t)), 351);
    // An open position's receipt cannot change under it.
    v.c().set_receipt(&v.h.other_asset);
    assert_eq!(v.try_code(action::ENTER, UNIT), 350);
}

#[test]
fn venue_receipt_cannot_be_spent_as_a_repayment() {
    // Only a sole founder's vault may carry debt.
    let h = H::with(Opts {
        members: 1,
        activate: false,
        debt_asset_is_base: Some(false),
        ..Opts::default()
    });
    let venue = deploy(&h.env, &h.vault, &h.asset);
    mandate_with(&h, 1, &[h.pool.clone(), venue.clone()]);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    // A receipt that is also the mandate's debt asset.
    let c = client(&h, &venue);
    let receipt = h.other_asset.clone();
    c.set_receipt(&receipt);
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &receipt).set_admin(&venue);
    h.env.set_auths(&[]);
    let mut t = h.ticket(root, action::ENTER, 100 * UNIT);
    t.pool = venue.clone();
    t.asset = h.asset.clone();
    h.exec(&t);
    let t = h.ticket(root, action::REPAY, UNIT);
    assert_eq!(code(h.try_exec(&t)), 330);
}

#[test]
fn venue_unwind_without_the_agent_when_paused_revoked_or_expired() {
    for stop in 0..3 {
        let v = new();
        let h = &v.h;
        v.enter(800 * UNIT);
        let m = h.members[0].clone();
        match stop {
            0 => h.pause(&h.members[2]),
            1 => h.revoke(&h.members[2]),
            _ => h.advance(2_000_000),
        }
        let id = h.request(&m, 600 * UNIT);
        h.no_auth();
        assert_eq!(code(h.v().try_execute_redeem(&id)), 325);
        h.auth(
            &h.members[1],
            &h.vault,
            "unwind_for_exit",
            (m.clone(), id, v.venue.clone()).into_val(&h.env),
        );
        assert_auth_failure(h.v().try_unwind_for_exit(&m, &id, &v.venue));
        // What is lacking (400 and 10 bps of the claim), sized for the 500 bps bound.
        let got = raised(400 * UNIT + 600 * UNIT / 1_000);
        assert_eq!(h.try_unwind(&m, id, &v.venue).unwrap().unwrap(), got);
        assert_eq!(
            (h.val().idle, v.held()),
            (200 * UNIT + got, 800 * UNIT - got)
        );
        assert_eq!(code(h.try_unwind(&m, id, &v.venue)), 327);
        assert_eq!(h.redeem(id), 600 * UNIT);
        v.clean();
    }
}

#[test]
fn venue_unwind_with_partial_liquidity_and_at_a_ruinous_price() {
    let v = new();
    let h = &v.h;
    v.enter(900 * UNIT);
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    // An answer above what was asked sells no more than the request lacks.
    let before = v.state();
    v.set(|b| {
        b.over_report = true;
        b.max_exit = i128::MAX;
    });
    let got = raised(500 * UNIT + 600 * UNIT / 1_000);
    assert_eq!(h.try_unwind(&m, id, &v.venue).unwrap().unwrap(), got);
    h.cancel(&m, id);
    v.set(|_| {});
    v.enter(got);
    assert_eq!(v.state(), before);
    let id = h.request(&m, 600 * UNIT);
    v.set(|b| b.max_exit = 0);
    assert_eq!(code(h.try_unwind(&m, id, &v.venue)), 325);
    v.set(|b| b.max_exit = 50 * UNIT);
    assert_eq!(h.try_unwind(&m, id, &v.venue).unwrap().unwrap(), 50 * UNIT);
    let before = v.state();
    v.set(|b| b.deliver_bps = 9_000);
    assert_eq!(code(h.try_unwind(&m, id, &v.venue)), 353);
    assert_eq!(v.state(), before);
    // Within the bound one call covers the request, slippage included.
    v.set(|b| b.deliver_bps = 9_600);
    h.try_unwind(&m, id, &v.venue).unwrap().unwrap();
    v.set(|_| {});
    let claim = 600 * UNIT * h.val().nav / h.val().total_shares;
    assert!(h.val().nav < 1_000 * UNIT && h.val().idle >= claim);
    assert_eq!(h.redeem(id), claim);
}

#[test]
fn venue_unwind_covers_the_worst_allowed_price_in_one_call() {
    let v = new();
    let h = &v.h;
    v.enter(900 * UNIT);
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    // One bp inside the bound, so that the venue's rounding does not decide it.
    v.set(|b| b.deliver_bps = 9_501);
    h.try_unwind(&m, id, &v.venue).unwrap().unwrap();
    assert_eq!(code(h.try_unwind(&m, id, &v.venue)), 327);
    h.redeem(id);
}

#[test]
fn venue_unwind_leaves_room_for_yield_before_the_payment() {
    // No slippage allowance, so only the buffer covers what accrues.
    let v = funded(Opts::default());
    let h = &v.h;
    let mut p = h.m().active().unwrap().params;
    p.version = 2;
    p.oracle_max_dev_bps = 0;
    h.activate(&p);
    let root = h.open_root();
    let mut t = h.ticket(root, action::ENTER, 900 * UNIT);
    t.pool = v.venue.clone();
    h.exec(&t);
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    let got = h.try_unwind(&m, id, &v.venue).unwrap().unwrap();
    assert_eq!(got, 500 * UNIT + 600 * UNIT / 1_000);
    // 5 bps of yield on the venue position: the claim grows past what was asked for.
    v.price(10_005, 10_000);
    assert!(h.redeem(id) > 600 * UNIT);
}

#[test]
fn venue_one_members_exit_leaves_the_others_claim() {
    let v = new();
    let h = &v.h;
    v.enter(900 * UNIT);
    v.price(6, 5);
    let claim = |i: usize| {
        let val = h.val();
        h.v().shares(&h.members[i]) * val.nav / val.total_shares
    };
    let before = claim(1);
    assert_eq!(before, 472 * UNIT);
    let id = h.request(&h.members[0], 600 * UNIT);
    h.try_unwind(&h.members[0], id, &v.venue).unwrap().unwrap();
    assert!((claim(1) - before).abs() <= 1);
    assert!((h.redeem(id) - 708 * UNIT).abs() <= 1);
    assert!((claim(1) - before).abs() <= 1);
}

#[test]
fn venue_removed_from_the_mandate_still_counts_and_can_be_unwound() {
    let v = new();
    let h = &v.h;
    v.enter(500 * UNIT);
    mandate_with(h, 2, core::slice::from_ref(&h.pool));
    assert_eq!(h.val().nav, 1_000 * UNIT);
    let root = h.open_root();
    let mut t = h.ticket(root, action::EXIT, UNIT);
    t.pool = v.venue.clone();
    assert_eq!(code(h.try_exec(&t)), 220);
    let id = h.request(&h.members[0], 600 * UNIT);
    h.try_unwind(&h.members[0], id, &v.venue).unwrap().unwrap();
    assert_eq!(h.redeem(id), 600 * UNIT);
}

#[test]
fn venue_positions_share_the_vault_limit_with_pools() {
    let h = H::with(Opts {
        activate: false,
        ..Opts::default()
    });
    let venues: std::vec::Vec<Address> =
        (0..8).map(|_| deploy(&h.env, &h.vault, &h.asset)).collect();
    // A mandate holds four rules, so positions accumulate across versions.
    let mut version = 0;
    let mut use_rules = |rules: &[Address]| {
        version += 1;
        mandate_with(&h, version, rules);
        h.open_root()
    };
    let go = |root: u64, pool: &Address, act: u32| {
        let mut t = h.ticket(root, act, UNIT);
        t.pool = pool.clone();
        h.try_exec(&t)
    };
    let root = use_rules(&venues[0..4]);
    h.deposit(&h.members[0], 100 * UNIT);
    for p in &venues[0..4] {
        go(root, p, action::ENTER).unwrap().unwrap();
    }
    let root = use_rules(&[
        venues[4].clone(),
        venues[5].clone(),
        venues[6].clone(),
        h.pool.clone(),
    ]);
    for p in &venues[4..7] {
        go(root, p, action::ENTER).unwrap().unwrap();
    }
    go(root, &h.pool, action::SUPPLY).unwrap().unwrap();
    let root = use_rules(&[venues[7].clone(), h.pool2.clone(), venues[0].clone()]);
    assert_eq!(code(go(root, &venues[7], action::ENTER)), 339);
    assert_eq!(code(go(root, &h.pool2, action::SUPPLY)), 339);
    // Adding to an open position needs no slot, and closing one frees it.
    go(root, &venues[0], action::ENTER).unwrap().unwrap();
    let mut t = h.ticket(root, action::EXIT, 10 * UNIT);
    t.pool = venues[0].clone();
    h.exec(&t);
    go(root, &venues[7], action::ENTER).unwrap().unwrap();
}

#[test]
fn venue_unwound_cash_is_earmarked_for_its_request() {
    let v = new();
    let h = &v.h;
    v.enter(900 * UNIT);
    let (a, b) = (h.members[0].clone(), h.members[1].clone());
    let first = h.request(&a, 600 * UNIT);
    // The venue can pay only part, so what A got must wait for A.
    v.set(|x| x.max_exit = 450 * UNIT);
    h.try_unwind(&a, first, &v.venue).unwrap().unwrap();
    assert_eq!(h.v().request(&first).unwrap().earmarked, 450 * UNIT);
    let second = h.request(&b, 400 * UNIT);
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&second)), 325);
    v.set(|_| {});
    h.try_unwind(&a, first, &v.venue).unwrap().unwrap();
    assert_eq!(h.redeem(first), 600 * UNIT);
}

#[test]
fn venue_enter_cannot_spend_earmarked_cash() {
    let v = new();
    let h = &v.h;
    v.enter(900 * UNIT);
    let a = h.members[0].clone();
    let id = h.request(&a, 600 * UNIT);
    h.try_unwind(&a, id, &v.venue).unwrap().unwrap();
    // The claim lacked 500; with the buffer 500.6 is held, not the surplus raised for slippage.
    let held = h.v().request(&id).unwrap().earmarked;
    assert_eq!(held, 500 * UNIT + 600 * UNIT / 1_000);
    let free = h.val().idle - held;
    // A loss leaves the claim and the reserve well below the earmark.
    v.price(1, 10);
    let mut t = v.ticket(action::ENTER, free + 1);
    t.pool = v.venue2.clone();
    assert_eq!(code(h.try_exec(&t)), 325);
    let mut t = v.ticket(action::ENTER, free);
    t.pool = v.venue2.clone();
    h.exec(&t);
}

// ---- receipts the vault no longer holds ----

impl V {
    /// Stands in for an issuer clawback.
    fn claw_back(&self, amount: i128) {
        self.h.env.mock_all_auths();
        soroban_sdk::token::TokenClient::new(&self.h.env, &self.receipt())
            .burn(&self.h.vault, &amount);
        self.h.env.set_auths(&[]);
    }
}

#[test]
fn venue_lost_receipts_are_not_counted_in_a_cash_redemption() {
    let v = new();
    v.enter(500 * UNIT);
    v.claw_back(v.held());
    assert_eq!(v.h.val().nav, 500 * UNIT);
    let id = v.h.request(&v.h.members[0], 500 * UNIT);
    assert_eq!(v.h.redeem(id), 250 * UNIT);
}

#[test]
fn venue_exit_and_unwind_sell_only_what_is_left() {
    for unwind in [false, true] {
        let v = new();
        v.enter(900 * UNIT);
        v.claw_back(400 * UNIT);
        assert_eq!(v.h.val().nav, 600 * UNIT);
        let received = if unwind {
            let id = v.h.request(&v.h.members[0], 600 * UNIT);
            v.h.try_unwind(&v.h.members[0], id, &v.venue)
                .unwrap()
                .unwrap()
        } else {
            v.h.exec(&v.ticket(action::EXIT, 900 * UNIT))
        };
        assert!(received > 0 && received <= 500 * UNIT);
        assert!(v.held() <= 500 * UNIT - received);
    }
}

#[test]
fn venue_a_position_with_nothing_left_blocks_nothing() {
    let v = new();
    v.enter(500 * UNIT);
    v.claw_back(v.held());
    // Not even priced, so a venue that no longer answers does not matter.
    v.set(|b| b.panic_value = true);
    assert_eq!(v.h.val().nav, 500 * UNIT);
    v.h.deposit(&v.h.members[2], 100 * UNIT);
    assert_eq!(v.try_code(action::EXIT, UNIT), 325);
    let mut t = v.ticket(action::ENTER, 400 * UNIT);
    t.pool = v.venue2.clone();
    v.h.exec(&t);
    let id = v.h.request(&v.h.members[0], 600 * UNIT);
    assert_eq!(code(v.h.try_unwind(&v.h.members[0], id, &v.venue)), 325);
    v.h.try_unwind(&v.h.members[0], id, &v.venue2)
        .unwrap()
        .unwrap();
}

#[test]
fn venue_entering_again_does_not_bring_lost_receipts_back() {
    let v = new();
    v.enter(500 * UNIT);
    v.claw_back(v.held());
    v.enter(100 * UNIT);
    assert_eq!(v.held(), 100 * UNIT);
    // A donation is still not counted.
    let nav = v.h.val().nav;
    v.mint_receipts(&v.h.vault, 500 * UNIT);
    assert_eq!(v.h.val().nav, nav);
}

#[test]
fn venue_the_mandate_bounds_the_price_deviation() {
    let v = new();
    let h = &v.h;
    let mut p = h.m().active().unwrap().params;
    p.version = 2;
    p.oracle_max_dev_bps = 1_001;
    h.auth(
        &h.members[0],
        &h.mandate,
        "propose",
        (h.members[0].clone(), p.clone()).into_val(&h.env),
    );
    assert_eq!(code(h.m().try_propose(&h.members[0], &p)), 105);
    p.oracle_max_dev_bps = 1_000;
    h.activate(&p);
    // At the widest bound a sale far below value is refused, not sized up to the whole position.
    let root = h.open_root();
    let mut t = h.ticket(root, action::ENTER, 800 * UNIT);
    t.pool = v.venue.clone();
    h.exec(&t);
    v.set(|b| b.deliver_bps = 1_000);
    let id = h.request(&h.members[1], 201 * UNIT);
    assert_eq!(code(h.try_unwind(&h.members[1], id, &v.venue)), 353);
    assert_eq!(v.held(), 800 * UNIT);
}
