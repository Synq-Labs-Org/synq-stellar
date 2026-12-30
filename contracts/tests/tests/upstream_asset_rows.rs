//! LOCAL_UPSTREAM cases over the real Blend pool code, on the harness of `upstream_asset.rs`. The Reflector
//! and Chainlink feeds are still fixtures.

use asset_common::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{Address, Vec};
use sync_asset_vault::MIN_MINT;
use sync_group_vault::blend::{PoolClient, Request};
use sync_tests::{Opts, H, QUOTE_AGE, UNIT};

use crate::asset_world::*;
use crate::upstream_pools::deploy_pools;
use crate::{advance, agent, borrow, position, repay, setup, PRICE};

fn mixed_terms_world() -> World {
    World::active(&setup(mode::MIXED), &Terms::new(mode::MIXED))
}

/// Cash, position and books of both assets: what a refused call must leave as it was.
fn untouched(w: &World) -> [i128; 9] {
    let book = w.v().book();
    [
        book.total_shares,
        book.free.get_unchecked(USDC),
        book.free.get_unchecked(XLM),
        w.balance(USDC, &w.vault),
        w.balance(XLM, &w.vault),
        position(w, USDC),
        position(w, XLM),
        w.balance(USDC, &w.addr("carol")),
        w.balance(XLM, &w.addr("carol")),
    ]
}

#[test]
fn two_equal_halves_are_worth_240_at_035_and_leave_as_50_and_200_each() {
    let w = mixed_terms_world();
    let alice = w.ratio("alice", 50 * UNIT, 200 * UNIT).unwrap();
    let bob = w.ratio("bob", 50 * UNIT, 200 * UNIT).unwrap();
    assert_eq!(alice, bob);
    assert_eq!(w.v().valuation(), (100 * UNIT, 400 * UNIT));
    agent(&w, action::SUPPLY, USDC, 80 * UNIT).unwrap();
    agent(&w, action::SUPPLY, XLM, 320 * UNIT).unwrap();

    // XLM moves from 0.25 to 0.35: the holdings do not, the value and the band do.
    w.feeds(3_500_000, 3_500_000, 60, 600);
    let (usdc, xlm) = w.v().valuation();
    assert_eq!((usdc, xlm), (100 * UNIT, 400 * UNIT));
    assert_eq!(usdc + xlm * 35 / 100, 240 * UNIT);
    let band = w.v().price();
    assert_eq!(band.lo_num * 10_000_000, band.lo_den * 3_430_000);
    assert_eq!(band.hi_num * 10_000_000, band.hi_den * 3_570_000);

    for who in ["alice", "bob"] {
        let shares = w.v().shares(&w.addr(who));
        assert_eq!(w.exit(who, shares), Ok((50 * UNIT, 200 * UNIT)));
    }
    assert_eq!(w.v().book().total_shares, 0);
}

#[test]
fn one_member_bringing_both_sides_holds_the_same_totals_and_the_one_asset_form_is_over_the_cap() {
    let w = mixed_terms_world();
    w.ratio("alice", 100 * UNIT, 400 * UNIT).unwrap();
    assert_eq!(w.v().valuation(), (100 * UNIT, 400 * UNIT));
    let shares = w.v().shares(&w.addr("alice"));
    assert_eq!(w.exit("alice", shares), Ok((100 * UNIT, 400 * UNIT)));

    // 100 USDC from one member and 400 XLM from another is half of the group in one priced
    // deposit: the contract's 10% cap refuses it, so that literal form cannot be shown.
    let w = mixed_terms_world();
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    assert_eq!(w.deposit("bob", XLM, 400 * UNIT), Err("PricedCap"));
}

#[test]
fn a_wrong_stale_or_zero_price_mints_nothing_over_a_real_position() {
    let mut terms = Terms::new(mode::MIXED);
    let bounds = terms.price.as_mut().unwrap();
    (bounds.min_rate, bounds.max_rate) = (2_000_000, 3_000_000);
    let w = World::active(&setup(mode::MIXED), &terms);
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    agent(&w, action::SUPPLY, XLM, 3_200 * UNIT).unwrap();
    borrow(&w, "p", USDC, 100 * UNIT);
    let before = untouched(&w);
    let now = w.now();
    for ((r, c, age_r, age_c), error) in [
        ((PRICE, PRICE, 601, 600), "PriceStale"),
        ((PRICE, PRICE, 60, 14_401), "PriceStale"),
        ((PRICE, PRICE * 103 / 100, 60, 600), "PriceDivergence"),
        ((0, PRICE, 60, 600), "PriceInvalid"),
        ((PRICE, 0, 60, 600), "PriceInvalid"),
        ((-PRICE, PRICE, 60, 600), "PriceInvalid"),
        ((3_500_000, 3_500_000, 60, 600), "PriceOutOfBounds"),
    ] {
        w.feeds(r, c, age_r, age_c);
        assert_eq!(w.deposit("carol", XLM, 100 * UNIT), Err(error));
        assert_eq!(outcome(w.v().try_price()).err(), Some(error));
        assert_eq!(untouched(&w), before, "{error}");
    }
    w.feeds(PRICE, PRICE, 60, 600);
    w.reflector_price("XLM", PRICE * 10_000_000, now + 61);
    assert_eq!(w.deposit("carol", XLM, 100 * UNIT), Err("PriceInvalid"));
    assert_eq!(untouched(&w), before);
    // The same deposit passes with a good price: nothing but the price refused it.
    w.feeds(PRICE, PRICE, 60, 600);
    assert!(w.deposit("carol", XLM, 100 * UNIT).is_ok());
}

#[test]
fn an_in_kind_exit_needs_no_price_and_every_other_condition_still_holds() {
    let w = mixed_terms_world();
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    w.ratio("bob", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 1_600 * UNIT).unwrap();
    agent(&w, action::SUPPLY, XLM, 6_400 * UNIT).unwrap();
    // Both feeds dead, and the pool's own feed a month old.
    w.at(w.now() + 30 * 86_400);
    w.feeds(0, 0, 100_000, 100_000);
    assert_eq!(w.deposit("carol", XLM, 100 * UNIT), Err("PriceInvalid"));

    let alice = w.addr("alice");
    let held = w.v().shares(&alice);
    let quarter = held / 4;
    let none = Vec::new(&w.env);
    let before = untouched(&w);

    w.env.set_auths(&[]);
    let unsigned = w
        .v()
        .try_redeem_in_kind(&alice, &quarter, &0, &0, &none, &w.key());
    assert!(unsigned.is_err());
    w.env.mock_all_auths();
    assert_eq!(untouched(&w), before);

    assert_eq!(w.exit("alice", held + 1), Err("InsufficientShares"));
    let too_much =
        w.v()
            .try_redeem_in_kind(&alice, &quarter, &(10_000 * UNIT), &0, &none, &w.key());
    assert_eq!(outcome(too_much), Err("MinOut"));
    assert_eq!(untouched(&w), before);

    let (usdc, xlm) = w.exit("alice", quarter).unwrap();
    assert_eq!((usdc, xlm), (250 * UNIT, 1_000 * UNIT));

    // Shares held for a queued request are not paid a second time.
    let id = w.key();
    w.v()
        .request_redeem(&alice, &quarter, &0, &0, &(w.now() + 86_400), &id);
    assert_eq!(w.exit("alice", held - quarter), Err("InsufficientShares"));

    // The pool lends its cash out: the slice that cannot be paid is refused whole.
    advance(&w, 1);
    let lent = position(&w, USDC);
    borrow(&w, "p", USDC, lent * 93 / 100);
    let bob = w.v().shares(&w.addr("bob"));
    let before = untouched(&w);
    assert_eq!(w.exit("bob", bob), Err("InsufficientLiquidity"));
    assert_eq!(w.v().shares(&w.addr("bob")), bob);
    assert_eq!(untouched(&w), before);
    repay(&w, "p", USDC);
    assert!(w.exit("bob", bob).is_ok());
}

/// Cash the vault's books do not count.
fn uncounted(w: &World, asset: u32) -> i128 {
    w.balance(asset, &w.vault) - w.v().book().free.get_unchecked(asset)
}

#[test]
fn a_donation_cannot_take_shares_from_a_later_member_of_a_real_pool_group() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    let gift = 10_000 * UNIT;
    // Before the first deposit, and again around a position.
    w.mint(USDC, &w.vault, gift);
    w.deposit("bob", USDC, UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, UNIT / 2).unwrap();
    w.mint(USDC, &w.vault, gift);
    assert_eq!(w.deposit("alice", USDC, 500 * UNIT), Ok(500 * UNIT));
    assert_eq!(w.v().valuation().0, 501 * UNIT);
    // Each leg of an exit rounds down, so a leaver may be an atom short and never over.
    let (got, _) = w.exit("alice", 500 * UNIT).unwrap();
    assert!((500 * UNIT - 1..=500 * UNIT).contains(&got), "{got}");
    let (got, _) = w.exit("bob", UNIT).unwrap();
    assert!((UNIT - 1..=UNIT + 1).contains(&got), "{got}");
    // All of the gifts are still there, outside the books: nobody was paid from them.
    assert_eq!(uncounted(&w, USDC), 2 * gift);
}

#[test]
fn dust_after_real_interest_never_mints_nothing_or_gains() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    borrow(&w, "p", USDC, 700 * UNIT);
    advance(&w, 200 * 86_400);
    repay(&w, "p", USDC);
    let held = w.v().valuation().0;
    let total = w.v().book().total_shares;
    assert!(held > total, "no interest: {held} {total}");

    let bob = w.addr("bob");
    let wallet = w.balance(USDC, &bob);
    let smallest = (MIN_MINT * held + total - 1) / total;
    for amount in [-1, 0] {
        assert_eq!(w.deposit("bob", USDC, amount), Err("BadAmount"));
    }
    for amount in [1, MIN_MINT, smallest - 1] {
        assert_eq!(w.deposit("bob", USDC, amount), Err("MinShares"), "{amount}");
    }
    assert_eq!((w.v().shares(&bob), w.balance(USDC, &bob)), (0, wallet));
    for _ in 0..20 {
        let had = w.balance(USDC, &bob);
        let shares = w.deposit("bob", USDC, smallest).unwrap();
        assert!(shares >= MIN_MINT);
        w.exit("bob", shares).unwrap();
        assert!(w.balance(USDC, &bob) <= had);
    }

    // One share is worth less than an atom of every leg: refused, and kept.
    let alice = w.addr("alice");
    let shares = w.v().shares(&alice);
    assert_eq!(w.exit("alice", 1), Err("NothingToPay"));
    assert_eq!(w.exit("alice", 0), Err("BadAmount"));
    assert_eq!(w.exit("alice", -1), Err("BadAmount"));
    assert_eq!(w.v().shares(&alice), shares);

    // One atom to the pool buys no pool token: refused with the cash in place.
    let cash = w.balance(USDC, &w.vault);
    assert!(agent(&w, action::SUPPLY, USDC, 1).is_err());
    assert_eq!(w.balance(USDC, &w.vault), cash);
}

#[test]
fn extreme_amounts_are_refused_or_exact_and_a_very_large_member_takes_nothing() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    borrow(&w, "p", USDC, 700 * UNIT);
    advance(&w, 30 * 86_400 + 1_234);

    let book = w.v().book();
    for amount in [i128::MAX, i128::MIN] {
        let refused = w.deposit("bob", USDC, amount);
        assert!(!matches!(refused, Ok(_) | Err("trap")), "{refused:?}");
        let refused = w.exit("alice", amount);
        assert!(!matches!(refused, Ok(_) | Err("trap")), "{refused:?}");
    }
    assert_eq!(w.v().book(), book);

    let large = 10_i128.pow(30);
    w.mint(USDC, &w.addr("bob"), large);
    let before = w.v().preview_redeem(&w.v().shares(&w.addr("alice"))).0;
    let had = w.balance(USDC, &w.addr("bob"));
    let shares = w.deposit("bob", USDC, large).unwrap();
    assert!(shares > 0 && shares < large);
    let with_him = w.v().preview_redeem(&w.v().shares(&w.addr("alice"))).0;
    assert!(with_him >= before - 1, "{before} {with_him}");
    let (got, _) = w.exit("bob", shares).unwrap();
    assert!(got <= large, "{got}");
    assert_eq!(w.balance(USDC, &w.addr("bob")), had - large + got);
    let after = w.v().preview_redeem(&w.v().shares(&w.addr("alice"))).0;
    assert!(after >= before, "{before} {after}");
}

#[test]
fn a_group_that_emptied_a_real_position_with_interest_can_start_again() {
    for seconds in [86_400 + 1, 30 * 86_400 + 1_234, 200 * 86_400 + 7] {
        let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
        w.deposit("alice", USDC, 600 * UNIT + 3).unwrap();
        w.deposit("bob", USDC, 400 * UNIT + 7).unwrap();
        agent(&w, action::SUPPLY, USDC, 700 * UNIT + 1).unwrap();
        borrow(&w, "p", USDC, 500 * UNIT);
        advance(&w, seconds);
        repay(&w, "p", USDC);
        for who in ["alice", "bob"] {
            w.exit(who, w.v().shares(&w.addr(who))).unwrap();
        }
        assert_eq!(w.v().book().total_shares, 0);
        let left = (w.v().book().free.get_unchecked(USDC), position(&w, USDC));
        assert_eq!(
            w.deposit("carol", USDC, 100 * UNIT),
            Ok(100 * UNIT),
            "{seconds}: left {left:?}"
        );
    }
}

/// Everything an agent's ticket could move or leave behind, the Blend pool's view of the vault included.
fn group_state(w: &World) -> std::vec::Vec<i128> {
    let mut state = std::vec![w.v().book().total_shares];
    for asset in [USDC, XLM] {
        state.push(w.v().book().free.get_unchecked(asset));
        state.push(position(w, asset));
        for who in ["vault", "payee", "merchant", "alice", "bob"] {
            state.push(w.balance(asset, &w.addr(who)));
        }
    }
    let p = PoolClient::new(&w.env, &w.pools["p"]).get_positions(&w.vault);
    assert_eq!((p.liabilities.len(), p.collateral.len()), (0, 0));
    state
}

#[test]
fn an_agent_out_of_bounds_is_refused_and_leaves_no_debt_or_charge() {
    let mut s = setup(mode::MIXED);
    // A second genuine pool of the same code, which the members did not name.
    s.pools.push(("q".to_string(), USDC));
    let mut terms = Terms::new(mode::MIXED);
    terms.rules = Some(std::vec![
        ("p".to_string(), USDC, 5_000),
        ("p".to_string(), XLM, 10_000),
    ]);
    for a in &mut terms.asset {
        (a.max_action, a.max_period_spend, a.agent_budget) = (600 * UNIT, 700 * UNIT, 1_500 * UNIT);
    }
    let w = World::active(&s, &terms);
    w.ratio("alice", 500 * UNIT, 500 * UNIT).unwrap();
    w.ratio("bob", 500 * UNIT, 500 * UNIT).unwrap();
    assert_eq!(wasm_hash(&w.pools["p"]), wasm_hash(&w.pools["q"]));
    let supply = |w: &World, asset, amount| w.ticket(action::SUPPLY, &w.pools["p"], asset, amount);
    let refused = |w: &World, t: &sync_common::Ticket, error: &str| {
        let before = group_state(w);
        assert_eq!(w.exec(t), Err(error));
        assert_eq!(group_state(w), before, "{error}");
    };

    // Money to a member or a merchant, by any action.
    for target in ["alice", "merchant"] {
        for act in [action::SUPPLY, action::WITHDRAW, action::EXPENSE] {
            let t = w.ticket(act, &w.addr(target), USDC, UNIT);
            refused(&w, &t, "PoolNotAllowed");
        }
    }
    // Spoofed targets: the unnamed pool, the vault itself, and a token the group does not hold.
    for target in [w.pools["q"].clone(), w.vault.clone()] {
        let t = w.ticket(action::SUPPLY, &target, USDC, UNIT);
        refused(&w, &t, "PoolNotAllowed");
    }
    let mut t = supply(&w, USDC, UNIT);
    t.asset = w
        .env
        .register_stellar_asset_contract_v2(w.addr("merchant"))
        .address();
    let before = group_state(&w);
    assert!(w.exec(&t).is_err());
    assert_eq!(group_state(&w), before);
    // A target that does not fit the action: the payee to lend to, a pool to pay as an expense.
    for (act, target) in [
        (action::SUPPLY, w.addr("payee")),
        (action::WITHDRAW, w.addr("payee")),
        (action::EXPENSE, w.pools["p"].clone()),
    ] {
        let t = w.ticket(act, &target, USDC, UNIT);
        refused(&w, &t, "PoolNotAllowed");
    }
    // Actions that do not exist here: borrowing, trading, anything else.
    for act in [0, 3, 4, 8, 256] {
        let t = w.ticket(act, &w.pools["p"], USDC, UNIT);
        refused(&w, &t, "ActionNotAllowed");
    }
    // Another signer in the agent's place, and no signature at all.
    let mut t = supply(&w, USDC, UNIT);
    t.agent = w.addr("alice");
    refused(&w, &t, "NotHolder");
    let t = supply(&w, USDC, UNIT);
    let before = group_state(&w);
    w.env.set_auths(&[]);
    assert!(w.v().try_execute(&t).is_err());
    // The pool and the token take nothing from the vault at anyone else's word.
    let usdc = soroban_sdk::token::Client::new(&w.env, &w.usdc);
    assert!(usdc
        .try_transfer(&w.vault, w.addr("merchant"), &UNIT)
        .is_err());
    let request = Request {
        request_type: 4,
        address: w.usdc.clone(),
        amount: UNIT,
    };
    assert!(PoolClient::new(&w.env, &w.pools["p"])
        .try_submit(
            &w.vault,
            &w.vault,
            &w.addr("merchant"),
            &soroban_sdk::vec![&w.env, request]
        )
        .is_err());
    w.env.mock_all_auths();
    assert_eq!(group_state(&w), before);

    // Over each cap in turn.
    refused(&w, &supply(&w, USDC, 600 * UNIT + 1), "BadAmount");
    refused(&w, &supply(&w, USDC, 550 * UNIT), "Exposure");
    refused(&w, &supply(&w, XLM, 601 * UNIT), "BadAmount");
    assert_eq!(agent(&w, action::SUPPLY, USDC, 500 * UNIT), Ok(500 * UNIT));
    refused(&w, &supply(&w, USDC, 201 * UNIT), "PeriodCap");
    assert_eq!(agent(&w, action::SUPPLY, XLM, 600 * UNIT), Ok(600 * UNIT));
    w.at(w.now() + 86_400);
    refused(&w, &supply(&w, XLM, 400 * UNIT), "LiquidReserve");
    let t = w.ticket(action::WITHDRAW, &w.pools["p"], USDC, 500 * UNIT + 1);
    refused(&w, &t, "BadAmount");
    let mut t = w.ticket(action::WITHDRAW, &w.pools["p"], USDC, 100 * UNIT);
    t.min_effect = 100 * UNIT - 1;
    refused(&w, &t, "MinEffect");
    // An expense over its cap, even to the named payee.
    let t = w.ticket(action::EXPENSE, &w.addr("payee"), USDC, 5 * UNIT + 1);
    refused(&w, &t, "ExpenseCap");
    // The whole budget of the lease, used up over three periods.
    w.at(w.now() + 86_400);
    w.feeds(PRICE, PRICE, 60, 600);
    for _ in 0..2 {
        agent(&w, action::WITHDRAW, USDC, 500 * UNIT).unwrap();
        w.at(w.now() + 86_400);
        agent(&w, action::SUPPLY, USDC, 500 * UNIT).unwrap();
    }
    w.at(w.now() + 86_400);
    agent(&w, action::WITHDRAW, USDC, 500 * UNIT).unwrap();
    refused(&w, &supply(&w, USDC, UNIT), "OverBudget");
}

#[test]
fn a_group_expense_is_capped_booked_and_charged_to_no_wallet_or_exit() {
    let mut terms = Terms::new(mode::USDC_ONLY);
    let w = World::new(&setup(mode::USDC_ONLY));
    terms.payee = None;
    w.adopt("mandate-1", &terms);
    w.deposit("alice", USDC, 500 * UNIT).unwrap();
    w.deposit("bob", USDC, 500 * UNIT).unwrap();
    let expense =
        |w: &World, amount| w.exec(&w.ticket(action::EXPENSE, &w.addr("payee"), USDC, amount));
    // No approved payee, no expense.
    assert_eq!(expense(&w, UNIT), Err("ActionNotAllowed"));

    terms.payee = Some("payee".to_string());
    w.adopt("mandate-2", &terms);
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    let wallets = ["alice", "bob"].map(|m| w.balance(USDC, &w.addr(m)));
    let lent = position(&w, USDC);
    let booked = |w: &World, spent: i128| {
        assert_eq!(w.v().book().free.get_unchecked(USDC), 200 * UNIT - spent);
        assert_eq!(w.balance(USDC, &w.vault), 200 * UNIT - spent);
        assert_eq!(w.balance(USDC, &w.addr("payee")), spent);
        assert_eq!(position(w, USDC), lent);
        assert_eq!(w.v().book().total_shares, 1_000 * UNIT);
        assert_eq!(
            ["alice", "bob"].map(|m| w.balance(USDC, &w.addr(m))),
            wallets
        );
    };
    assert_eq!(expense(&w, 5 * UNIT + 1), Err("ExpenseCap"));
    for n in 1..=4 {
        assert_eq!(expense(&w, 5 * UNIT), Ok(5 * UNIT));
        booked(&w, n * 5 * UNIT);
    }
    assert_eq!(expense(&w, 1), Err("ExpenseCap"));
    booked(&w, 20 * UNIT);
    w.at(w.now() + 86_400);
    assert_eq!(expense(&w, 5 * UNIT), Ok(5 * UNIT));
    booked(&w, 25 * UNIT);

    // An expense is paid from cash that is spare: never out of the pool, never below the reserve.
    terms.asset[0].expense_max_op = 500 * UNIT;
    terms.asset[0].expense_max_period = 500 * UNIT;
    w.adopt("mandate-3", &terms);
    assert_eq!(expense(&w, 100 * UNIT), Err("LiquidReserve"));
    assert_eq!(expense(&w, 176 * UNIT), Err("InsufficientLiquidity"));
    booked(&w, 25 * UNIT);

    // Stopping the agent stops expenses, and neither a stop nor an empty wallet holds an exit back.
    w.m().pause(&w.addr("bob"));
    assert_eq!(expense(&w, UNIT), Err("Paused"));
    let alice = w.addr("alice");
    w.burn_from(USDC, &alice, w.balance(USDC, &alice));
    // Each takes exactly half of what the group has left: nothing is taken for the expenses again.
    assert_eq!(w.exit("alice", 500 * UNIT), Ok((487 * UNIT + UNIT / 2, 0)));
    assert_eq!(w.balance(USDC, &alice), 487 * UNIT + UNIT / 2);
    assert_eq!(w.exit("bob", 500 * UNIT), Ok((487 * UNIT + UNIT / 2, 0)));
    assert_eq!(w.balance(USDC, &w.addr("payee")), 25 * UNIT);
    assert_eq!((w.balance(USDC, &w.vault), position(&w, USDC)), (0, 0));
}

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
    /// From one atom to about two thousand units.
    fn amount(&mut self) -> i128 {
        let scale = 10_i128.pow(self.below(8) as u32 + 3);
        i128::from(self.below(2_000)) * scale / 1_000 + 1
    }
}

/// The members, the payee, the vault, the pool and the pool's borrowers hold every token there is.
fn everywhere(w: &World, asset: u32) -> i128 {
    let mut places: std::vec::Vec<_> = MEMBERS.iter().map(|m| w.addr(m)).collect();
    places.extend([w.addr("payee"), w.vault.clone(), w.pools["p"].clone()]);
    for a in [USDC, XLM] {
        places.push(w.addr(&format!("borrower-p-{a}")));
    }
    places.iter().map(|p| w.balance(asset, p)).sum()
}

/// A third party takes between half and fifteen sixteenths of the pool's cash; returns what was minted to them as collateral.
fn take_cash(w: &World, asset: u32, roll: u64) -> Option<i128> {
    let amount = w.balance(asset, &w.pools["p"]) * i128::from(roll + 1) / 16;
    let who = w.addr(&format!("borrower-p-{asset}"));
    let collateral = amount * 10 + 1_000 * UNIT;
    if amount <= 0 {
        return None;
    }
    w.mint(1 - asset, &who, collateral);
    let request = |request_type, asset: u32, amount| Request {
        request_type,
        address: w.token(asset),
        amount,
    };
    let requests = soroban_sdk::vec![
        &w.env,
        request(2, 1 - asset, collateral),
        request(4, asset, amount)
    ];
    // The pool may refuse on its own limits; the collateral then stays with the borrower.
    let _ = PoolClient::new(&w.env, &w.pools["p"]).try_submit(&who, &who, &who, &requests);
    Some(collateral)
}

fn borrows(w: &World, asset: u32) -> bool {
    let pool = PoolClient::new(&w.env, &w.pools["p"]);
    let index = pool.get_reserve(&w.token(asset)).config.index;
    pool.get_positions(&w.addr(&format!("borrower-p-{asset}")))
        .liabilities
        .get(index)
        .unwrap_or(0)
        > 0
}

/// Value of the group and its shares, with XLM at `price` USDC per XLM scaled by 1e7.
fn worth(w: &World, price: i128) -> (i128, i128) {
    let v = w.v().valuation();
    // Alone, XLM is its own unit.
    let xlm = if w.mode == mode::MIXED {
        v.1 * price / 10_000_000
    } else {
        v.1
    };
    (v.0 + xlm, w.v().book().total_shares)
}

fn check(w: &World, minted: [i128; 2]) {
    let book = w.v().book();
    let (mut shares, mut locked) = (0, 0);
    for h in w.v().holders().iter() {
        let (s, l) = (w.v().shares(&h), w.v().locked(&h));
        assert!(s > 0 && (0..=s).contains(&l), "{s} {l}");
        shares += s;
        locked += l;
    }
    assert_eq!((shares, locked), (book.total_shares, book.locked));
    for a in [USDC, XLM] {
        let (free, earmarked) = (book.free.get_unchecked(a), book.earmarked.get_unchecked(a));
        assert!(0 <= earmarked && earmarked <= free && free <= w.balance(a, &w.vault));
        assert_eq!(everywhere(w, a), minted[a as usize], "asset {a}");
    }
}

/// How often each path succeeded.
#[derive(Default, Debug)]
struct Paths {
    deposit: u32,
    supply: u32,
    withdraw: u32,
    exit: u32,
    queued: u32,
    unwound: u32,
    processed: u32,
    expense: u32,
    borrowed: u32,
    short: u32,
    forced_short: u32,
    priced_moves: u32,
}

/// Every so many steps of a history, an exit the pool cannot pay is brought about.
const SHORT_EVERY: u32 = 60;

/// Every third party repays and takes their collateral out again. Returns what was minted to repay.
fn settle_loans(w: &World) -> [i128; 2] {
    let mut minted = [0, 0];
    for a in [USDC, XLM] {
        // One repayment covers at most 100,000 units.
        while borrows(w, a) {
            repay(w, "p", a);
            minted[a as usize] += 100_000 * UNIT;
        }
    }
    // Only now: collateral is the other side's supply, and may be on loan until then.
    for a in [USDC, XLM] {
        let who = w.addr(&format!("borrower-p-{a}"));
        let request = Request {
            request_type: 3,
            address: w.token(1 - a),
            amount: i64::MAX as i128,
        };
        // Refused when there is no collateral to take.
        let _ = PoolClient::new(&w.env, &w.pools["p"]).try_submit(
            &who,
            &who,
            &who,
            &soroban_sdk::vec![&w.env, request],
        );
    }
    minted
}

/// One member puts in far more than the others, the agent lends all spare cash and a third party borrows
/// until the pool holds 6% of it: the member's slice cannot be paid and is refused whole. After repayment
/// they leave. Returns what was minted to third parties, by asset.
fn short_exit(w: &World, who: &str, asset: u32) -> [i128; 2] {
    // With no other supply or loan in the pool, its cash is the vault's own.
    let mut minted = settle_loans(w);
    let large = 50_000 * UNIT;
    if w.mode == mode::MIXED {
        w.ratio(who, large, large).unwrap();
    } else {
        w.deposit(who, asset, large).unwrap();
    }
    // A mixed group may hold next to nothing of one side: then the other side is the short one.
    let v = w.v().valuation();
    let asset = match if asset == USDC { v.0 } else { v.1 } {
        held if held < 10_000 * UNIT => 1 - asset,
        _ => asset,
    };
    let spare = w.v().book().free.get_unchecked(asset);
    agent(w, action::SUPPLY, asset, spare).unwrap();

    let borrower = w.addr(&format!("borrower-p-{asset}"));
    let amount = w.balance(asset, &w.pools["p"]) - position(w, asset) * 6 / 100;
    assert!(amount > 0, "the pool is already that short");
    let collateral = amount * 10 + 1_000 * UNIT;
    w.mint(1 - asset, &borrower, collateral);
    let request = |request_type, asset: u32, amount| Request {
        request_type,
        address: w.token(asset),
        amount,
    };
    PoolClient::new(&w.env, &w.pools["p"]).submit(
        &borrower,
        &borrower,
        &borrower,
        &soroban_sdk::vec![
            &w.env,
            request(2, 1 - asset, collateral),
            request(4, asset, amount)
        ],
    );

    let member = w.addr(who);
    let shares = w.v().shares(&member) - w.v().locked(&member);
    let state = || (w.v().book(), position(w, asset), w.balance(asset, &member));
    let before = state();
    assert_eq!(w.exit(who, shares), Err("InsufficientLiquidity"));
    assert_eq!(state(), before);
    let after = settle_loans(w);
    w.exit(who, shares).unwrap();
    for i in 0..2 {
        minted[i] += after[i];
    }
    minted[1 - asset as usize] += collateral;
    minted
}

fn history(mode_: u32, seed: u64, steps: u32, paths: &mut Paths) {
    let mut terms = Terms::new(mode_);
    for a in &mut terms.asset {
        a.min_liquid_bps = 0;
    }
    terms.max_exposure_bps = 10_000;
    let w = World::active(&setup(mode_), &terms);
    let mut rng = Rng(seed);
    let mut price = PRICE;
    let mut minted = [everywhere(&w, USDC), everywhere(&w, XLM)];
    let assets: &[u32] = match mode_ {
        mode::USDC_ONLY => &[USDC],
        mode::XLM_ONLY => &[XLM],
        _ => &[USDC, XLM],
    };
    let pool = w.pools["p"].clone();
    let mut queue: std::vec::Vec<(&str, soroban_sdk::BytesN<32>)> = std::vec::Vec::new();

    for step in 0..steps {
        let who = MEMBERS[rng.below(4) as usize];
        let member = w.addr(who);
        let asset = assets[rng.below(assets.len() as u64) as usize];
        if step % SHORT_EVERY == SHORT_EVERY - 1 {
            // Cash held for queued exits could not be lent: those requests are withdrawn first.
            for (owner, id) in queue.drain(..) {
                let owner = w.addr(owner);
                w.v().cancel_redeem(&owner, &owner, &id);
            }
            let added = short_exit(&w, who, asset);
            minted = [minted[0] + added[0], minted[1] + added[1]];
            paths.forced_short += 1;
            check(&w, minted);
            continue;
        }
        let before = worth(&w, price);
        let (mut spent, mut moved) = (false, false);
        match rng.below(16) {
            0 | 1 => {
                paths.deposit += u32::from(w.deposit(who, asset, rng.amount()).is_ok());
            }
            2 if mode_ == mode::MIXED => {
                let ok = w.ratio(who, rng.amount(), rng.amount() * 4).is_ok();
                paths.deposit += u32::from(ok);
            }
            3 => {
                let amount = if rng.below(2) == 0 {
                    w.v().book().free.get_unchecked(asset)
                } else {
                    rng.amount()
                };
                paths.supply += u32::from(agent(&w, action::SUPPLY, asset, amount).is_ok());
            }
            4 => {
                let amount = rng.amount().min(position(&w, asset));
                paths.withdraw += u32::from(agent(&w, action::WITHDRAW, asset, amount).is_ok());
            }
            5 => {
                let have = w.v().shares(&member) - w.v().locked(&member);
                let part = have / (i128::from(rng.below(2)) + 1);
                match w.exit(who, part) {
                    Ok(_) => paths.exit += 1,
                    Err("InsufficientLiquidity") => paths.short += 1,
                    Err(_) => {}
                }
            }
            6 => {
                let have = w.v().shares(&member) - w.v().locked(&member);
                let id = w.key();
                let deadline = w.now() + 10 * 86_400;
                let r = w
                    .v()
                    .try_request_redeem(&member, &have, &0, &0, &deadline, &id);
                if outcome(r).is_ok() {
                    paths.queued += 1;
                    queue.push((who, id));
                }
            }
            7..=9 if !queue.is_empty() => {
                let k = rng.below(queue.len() as u64) as usize;
                let (owner, id) = queue[k].clone();
                let owner = w.addr(owner);
                match rng.below(4) {
                    0 | 1 => {
                        let r = outcome(w.v().try_unwind_for_exit(&owner, &id, &pool, &asset));
                        paths.unwound += u32::from(r.is_ok());
                    }
                    2 => {
                        if outcome(w.v().try_process_redemption(&owner, &id)).is_ok() {
                            paths.processed += 1;
                            queue.remove(k);
                        }
                    }
                    _ => {
                        if outcome(w.v().try_cancel_redeem(&owner, &owner, &id)).is_ok() {
                            queue.remove(k);
                        }
                    }
                }
            }
            10 => {
                if let Some(collateral) = take_cash(&w, asset, 7 + rng.below(8)) {
                    minted[1 - asset as usize] += collateral;
                    paths.borrowed += u32::from(borrows(&w, asset));
                }
            }
            11 if borrows(&w, asset) => {
                repay(&w, "p", asset);
                minted[asset as usize] += 100_000 * UNIT;
            }
            12 => {
                let amount = rng.amount().min(w.balance(asset, &member));
                if amount > 0 {
                    token_send(&w, asset, &member, &w.vault, amount);
                }
            }
            13 => {
                let amount = rng.amount() % UNIT;
                let t = w.ticket(action::EXPENSE, &w.addr("payee"), asset, amount);
                if w.exec(&t).is_ok() {
                    paths.expense += 1;
                    spent = true;
                }
            }
            14 if mode_ == mode::MIXED => {
                price = 2_000_000 + i128::from(rng.below(1_500_001));
                w.feeds(price, price, 60, 600);
                paths.priced_moves += 1;
                moved = true;
            }
            _ => {
                advance(&w, rng.below(40_000) + 1);
                w.feeds(price, price, 60, 600);
            }
        }
        check(&w, minted);
        let after = worth(&w, price);
        // No call takes value per share from those already in, beyond a few atoms of rounding.
        if !spent && !moved && before.1 > 0 && after.1 > 0 {
            assert!(
                (after.0 + 4) * before.1 >= before.0 * after.1,
                "seed {seed} step {step}: {before:?} to {after:?}"
            );
        }
    }

    // With the loans repaid, everyone leaves and nothing is left owed.
    let added = settle_loans(&w);
    minted = [minted[0] + added[0], minted[1] + added[1]];
    for (owner, id) in queue {
        let owner = w.addr(owner);
        w.v().cancel_redeem(&owner, &owner, &id);
    }
    for who in MEMBERS {
        let shares = w.v().shares(&w.addr(who));
        if shares > 0 {
            match w.exit(who, shares) {
                Ok(_) => {}
                // A slice that rounds to nothing in every leg.
                Err("NothingToPay") => assert!(shares < 100, "{who} {shares}"),
                Err(e) => panic!("seed {seed}: {who} cannot leave: {e}"),
            }
        }
        check(&w, minted);
    }
}

#[test]
fn random_histories_over_a_real_pool_conserve_every_token() {
    let (seeds, steps) = (8_u64, 240);
    for mode_ in [mode::USDC_ONLY, mode::XLM_ONLY, mode::MIXED] {
        let mut paths = Paths::default();
        for seed in 1..=seeds {
            history(
                mode_,
                0x9e37_79b9_7f4a_7c15 ^ (seed * 7_919) ^ (u64::from(mode_) << 40),
                steps,
                &mut paths,
            );
        }
        std::println!("mode {mode_}: {paths:?}");
        let p = &paths;
        let floor = [
            p.deposit,
            p.supply,
            p.withdraw,
            p.exit,
            p.queued,
            p.unwound,
            p.processed,
            p.expense,
            p.borrowed,
        ];
        assert!(floor.iter().all(|n| *n >= 3), "mode {mode_}: {paths:?}");
        // Random exits seldom find the pool short, so each history also brings it about.
        let forced = seeds * u64::from(steps / SHORT_EVERY);
        assert_eq!(u64::from(p.forced_short), forced, "mode {mode_}");
        assert!(mode_ != mode::MIXED || p.priced_moves >= 10);
    }
}

/// The code the earlier group contracts were released with (evidence/P20/raw/clean-build-hashes.txt).
const RELEASED: [(&str, &str); 3] = [
    (
        "sync_group_vault",
        "2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d",
    ),
    (
        "sync_mandate",
        "fedb4b1e9c741d5fc2e4bd22f44a98f21e63cb057e4b068e64c4fa26b6bfb537",
    ),
    (
        "sync_authority",
        "1598aa8a59657d47ff31c56c3bff93b7013a3691a60a3070db07c33f28833245",
    ),
];

fn released(name: &str) -> std::vec::Vec<u8> {
    let dir = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../target/wasm32v1-none/release/"
    );
    std::fs::read(format!("{dir}{name}.wasm")).expect("run `stellar contract build` first")
}

/// The earlier group as released, lending in a real pool, with two members in and part of it lent.
fn old_group() -> (H, std::vec::Vec<Address>) {
    let mut h = H::with(Opts {
        activate: false,
        ..Default::default()
    });
    h.env.ledger().with_mut(|l| l.timestamp = NOW);
    h.env.mock_all_auths();
    let admin = Address::generate(&h.env);
    let (pools, _) = deploy_pools(&h.env, &admin, &h.asset, &h.other_asset, 2);
    (h.pool, h.pool2) = (pools[0].clone(), pools[1].clone());
    let mut founders = soroban_sdk::Vec::new(&h.env);
    for m in &h.members {
        founders.push_back(m.clone());
    }
    h.env.register_at(
        &h.mandate,
        released("sync_mandate").as_slice(),
        (
            h.group_id.clone(),
            h.vault.clone(),
            h.authority.clone(),
            h.asset.clone(),
            founders,
        ),
    );
    h.env.register_at(
        &h.authority,
        released("sync_authority").as_slice(),
        (h.mandate.clone(), h.vault.clone()),
    );
    h.env.register_at(
        &h.vault,
        released("sync_group_vault").as_slice(),
        (
            h.mandate.clone(),
            h.authority.clone(),
            h.asset.clone(),
            QUOTE_AGE,
            sync_tests::MIN_FIRST,
        ),
    );
    (h, pools)
}

#[test]
fn the_released_group_is_unchanged_by_a_new_group_on_the_same_pool() {
    let (h, pools) = old_group();
    for ((name, hash), at) in RELEASED.iter().zip([&h.vault, &h.mandate, &h.authority]) {
        let code: std::string::String = h
            .wasm_hash(at)
            .to_array()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(&code, hash, "{name}");
    }
    // Its own history first.
    h.activate(&h.params(1));
    let (a, b) = (h.members[0].clone(), h.members[1].clone());
    h.deposit(&a, 600 * UNIT);
    h.deposit(&b, 400 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, sync_common::action::SUPPLY, 300 * UNIT));
    let old = |h: &H| {
        (
            [&h.vault, &h.mandate, &h.authority].map(|c| h.wasm_hash(c)),
            h.hash(),
            h.v().shares(&a),
            h.v().shares(&b),
            h.val().total_shares,
            h.val().debt,
            h.balance(&h.vault),
            h.v().position(&h.pool).collateral,
            h.a().lease(&root).unwrap().spent,
        )
    };
    let before = old(&h);

    // The new group, in the same ledger, on the same token and the same pool.
    let mut s = setup(mode::MIXED);
    s.deploy = None;
    s.host = Some((h.env.clone(), h.asset.clone(), h.other_asset.clone()));
    let mut w = World::new(&s);
    w.pools.insert("p".to_string(), pools[0].clone());
    w.adopt("mandate-1", &Terms::new(mode::MIXED));
    for (new, earlier) in [
        (&w.vault, &h.vault),
        (&w.mandate, &h.mandate),
        (&w.authority, &h.authority),
    ] {
        assert_ne!(wasm_hash(new), wasm_hash(earlier));
    }
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    agent(&w, action::SUPPLY, XLM, 3_200 * UNIT).unwrap();
    assert_eq!(old(&h), before);

    // Neither group's vault obeys the other's ticket.
    let new_ticket = w.ticket(action::SUPPLY, &pools[0], USDC, UNIT);
    assert!(h.v().try_execute(&new_ticket).is_err());
    let old_ticket = h.ticket(root, sync_common::action::SUPPLY, UNIT);
    assert!(w.v().try_execute(&old_ticket).is_err());
    assert_eq!(old(&h), before);

    w.exit("alice", w.v().shares(&w.addr("alice"))).unwrap();
    assert_eq!(old(&h), before);

    // The earlier group still works the earlier way, and pays each member what they put in.
    h.env.mock_all_auths();
    h.exec(&h.ticket(root, sync_common::action::WITHDRAW, 300 * UNIT));
    for (member, put_in) in [(&a, 600 * UNIT), (&b, 400 * UNIT)] {
        let had = h.balance(member);
        let id = h.request(member, h.v().shares(member));
        h.redeem(id);
        let got = h.balance(member) - had;
        assert!((put_in - 2..=put_in).contains(&got), "{got} of {put_in}");
    }
}

#[test]
fn a_group_expense_waits_until_every_holder_has_approved_the_terms() {
    let w = World::active(&setup(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 500 * UNIT).unwrap();
    w.deposit("dave", USDC, 500 * UNIT).unwrap();
    agent(&w, action::SUPPLY, USDC, 800 * UNIT).unwrap();
    let expense = |w: &World| w.exec(&w.ticket(action::EXPENSE, &w.addr("payee"), USDC, UNIT));
    assert_eq!(expense(&w), Ok(UNIT));

    // New terms without dave, who still holds shares and never signed them away.
    let mut terms = Terms::new(mode::USDC_ONLY);
    terms.members = ["alice", "bob", "carol"].map(String::from).to_vec();
    let approve = |name: &str, who: &[&str]| {
        w.propose("alice", name, &terms, w.now() + 20 * 86_400)
            .unwrap();
        for m in who {
            w.m().approve(&w.addr(m), &w.hash(name));
        }
    };
    approve("mandate-2", &["alice", "bob", "carol", "dave"]);
    w.m().activate(&w.hash("mandate-2"));
    assert_eq!(expense(&w), Ok(UNIT));
    approve("mandate-3", &["alice", "bob", "carol"]);
    w.at(w.now() + 7 * 86_400);
    w.m().activate(&w.hash("mandate-3"));

    let before = (w.v().book(), w.balance(USDC, &w.addr("payee")));
    assert_eq!(expense(&w), Err("HolderUnapproved"));
    assert_eq!((w.v().book(), w.balance(USDC, &w.addr("payee"))), before);
}
