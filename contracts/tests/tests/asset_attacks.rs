//! Every attack of the two design reviews, and of the contract takeover attempts, as a test against the
//! contracts. Exits are in `asset_exits`.

use asset_common::*;
use soroban_sdk::{Address, BytesN, Vec};
use sync_asset_vault::Leg;
use sync_common::Intent;
use sync_tests::UNIT;

use crate::asset_exits::group;
use crate::asset_world::*;

const PRICE: i128 = 2_500_000; // 0.25 USDC per XLM

fn priced(
    w: &World,
    who: &str,
    asset: u32,
    amount: i128,
    allow: bool,
    terms: &str,
) -> Result<i128, &'static str> {
    let m = w.addr(who);
    outcome(w.v().try_deposit(
        &m,
        &m,
        &asset,
        &amount,
        &0,
        &w.hash(terms),
        &(w.now() + 1_000),
        &w.key(),
        &allow,
    ))
}

fn mixed() -> World {
    let w = group(mode::MIXED);
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    w
}

/// Alice's value per share at the true price, scaled by 1e9.
fn worth(w: &World) -> i128 {
    let v = w.v().valuation();
    (v.0 + v.1 / 4) * 1_000_000_000 / w.v().book().total_shares
}

#[test]
fn a_donation_never_moves_the_share_price() {
    let w = group(mode::USDC_ONLY);
    // The inflation attack: a minimal first deposit, then a large transfer straight to the vault.
    w.deposit("bob", USDC, UNIT).unwrap();
    w.mint(USDC, &w.vault, 10_000 * UNIT);
    assert_eq!(w.deposit("alice", USDC, 500 * UNIT), Ok(500 * UNIT));
    assert_eq!(w.exit("alice", 500 * UNIT), Ok((500 * UNIT, 0)));
    assert_eq!(w.exit("bob", UNIT), Ok((UNIT, 0)));
    assert_eq!(w.deposit("carol", USDC, UNIT), Ok(UNIT));
}

#[test]
fn a_mixed_group_gets_both_assets_without_a_price_only_at_its_start() {
    let terms = Terms::new(mode::MIXED);
    let mut setup = Setup::new(mode::MIXED);
    setup.allow_priced = false;
    let w = World::active(&setup, &terms);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    assert_eq!(w.deposit("bob", XLM, 400 * UNIT), Err("PricedDisabled"));
    assert!(w.ratio("bob", 100 * UNIT, 400 * UNIT).is_ok());
    assert_eq!(w.v().valuation().1, 0);
}

#[test]
fn dust_of_the_other_asset_cannot_be_planted_to_price_another_members_deposit() {
    let w = mixed();
    w.exit("alice", w.v().shares(&w.addr("alice"))).unwrap();
    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    // Below the smallest priced deposit: no way to put XLM in.
    assert_eq!(
        priced(&w, "bob", XLM, 41_000, true, "mandate-1"),
        Err("PricedTooSmall")
    );
    assert_eq!(w.v().valuation().1, 0);
    // With real XLM in the group, a member who did not allow a price is refused, never priced.
    priced(&w, "bob", XLM, 100 * UNIT, true, "mandate-1").unwrap();
    assert_eq!(
        priced(&w, "carol", USDC, 50 * UNIT, false, "mandate-1"),
        Err("PricedNotAllowed")
    );
}

#[test]
fn one_member_cannot_take_every_priced_place() {
    let w = mixed();
    for _ in 0..2 {
        let shares = priced(&w, "bob", XLM, 50 * UNIT, true, "mandate-1").unwrap();
        w.exit("bob", shares).unwrap();
    }
    // Leaving does not free the places.
    assert_eq!(
        priced(&w, "bob", XLM, 50 * UNIT, true, "mandate-1"),
        Err("PricedCap")
    );
    assert!(priced(&w, "carol", XLM, 50 * UNIT, true, "mandate-1").is_ok());
}

#[test]
fn terms_above_the_priced_ceilings_are_never_proposed() {
    let w = World::new(&Setup::new(mode::MIXED));
    let mut t = Terms::new(mode::MIXED);
    let try_ = |t: &Terms| w.propose("alice", "x", t, w.now() + 100);
    t.period_secs = 3_600;
    assert_eq!(try_(&t), Err("BadParams"));
    t = Terms::new(mode::MIXED);
    let edits: [fn(&mut PriceTerms); 6] = [
        |p| p.period.bps = 1_001,
        |p| p.life_bps = 2_001,
        |p| p.haircut_bps = 199,
        |p| p.reflector_max_age = 601,
        |p| p.xlm_max_age = 14_401,
        |p| p.max_divergence_bps = 201,
    ];
    for edit in edits {
        let mut bad = t.clone();
        edit(bad.price.as_mut().unwrap());
        assert_eq!(try_(&bad), Err("BadParams"));
    }
}

#[test]
fn oracles_a_hundred_times_too_high_cannot_take_more_than_the_life_cap() {
    let w = mixed();
    let before = worth(&w);
    let mut taken = 0;
    let mut name = "mandate-1".to_string();
    for version in 0..4 {
        for day in 0..12 {
            w.at(w.now() + 86_400);
            w.feeds(100 * PRICE, 100 * PRICE, 60, 600);
            let who = ["bob", "carol", "dave"][day % 3];
            // The largest XLM amount the caps let through, by halving.
            let mut amount = 100_000 * UNIT;
            while amount > UNIT {
                if let Ok(shares) = priced(&w, who, XLM, amount, true, &name) {
                    taken += 1;
                    w.exit(who, shares).unwrap();
                    break;
                }
                amount = amount * 9 / 10;
            }
        }
        // New terms, approved by everyone, do not give the life cap back.
        name = format!("again-{version}");
        w.adopt(&name, &Terms::new(mode::MIXED));
    }
    assert!(taken > 0, "the attack never got in, so nothing was tested");
    assert!(w.v().book().priced_life_ppm <= 200_000);
    let after = worth(&w);
    assert!(after >= before * 80 / 100, "{before} {after}");
}

#[test]
fn a_bad_price_never_mints() {
    let w = mixed();
    let now = w.now();
    let go = |w: &World| priced(w, "bob", XLM, 100 * UNIT, true, "mandate-1");
    for (feeds, error) in [
        ((PRICE, PRICE, 601, 600), "PriceStale"),
        ((PRICE, PRICE, 60, 14_401), "PriceStale"),
        ((PRICE, PRICE * 103 / 100, 60, 600), "PriceDivergence"),
        ((0, PRICE, 60, 600), "PriceInvalid"),
        ((PRICE, -PRICE, 60, 600), "PriceInvalid"),
    ] {
        w.feeds(feeds.0, feeds.1, feeds.2, feeds.3);
        assert_eq!(go(&w), Err(error));
    }
    w.feeds(PRICE, PRICE, 60, 600);
    w.reflector_price("XLM", PRICE * 10_000_000, now + 61);
    assert_eq!(go(&w), Err("PriceInvalid"));
}

#[test]
fn an_expense_can_only_reach_an_outside_payee_and_a_refusing_one_changes_nothing() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    for payee in ["vault", "agent"] {
        let mut t = Terms::new(mode::USDC_ONLY);
        t.payee = Some(payee.to_string());
        assert_eq!(w.propose("alice", "x", &t, w.now() + 100), Err("BadParams"));
    }
    let base = w.params(&Terms::new(mode::USDC_ONLY), 1, w.now() + 100);
    for payee in [
        w.usdc.clone(),
        w.xlm.clone(),
        w.mandate.clone(),
        w.authority.clone(),
        w.pools["p"].clone(),
    ] {
        let mut p = base.clone();
        p.expense_payee = Vec::from_array(&w.env, [payee]);
        assert_eq!(
            outcome(w.m().try_propose(&w.addr("alice"), &p)),
            Err("BadParams")
        );
    }

    w.adopt("mandate-1", &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let payee = w.addr("payee");
    let pay = w.ticket(action::EXPENSE, &payee, USDC, UNIT);
    w.block(&payee);
    assert!(w.exec(&pay).is_err());
    assert_eq!(w.v().book().free.get_unchecked(0), 100 * UNIT);
    assert_eq!(w.exit("alice", 10 * UNIT), Ok((10 * UNIT, 0)));
    // Nothing was used up: the same ticket pays once the payee can receive, and only once.
    w.unblock(&payee);
    assert!(w.exec(&pay).is_ok());
    assert_eq!(w.balance(USDC, &payee), UNIT);
    assert_eq!(w.exec(&pay), Err("NonceUsed"));
    // Not to anyone else: the authority knows only the payee and the pools.
    let other = w.ticket(action::EXPENSE, &w.addr("agent"), USDC, UNIT);
    assert_eq!(w.exec(&other), Err("PoolNotAllowed"));
}

#[test]
fn worthless_pool_dust_does_not_block_the_next_first_deposit() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.supply("p", USDC, 1).unwrap();
    w.pool("p")
        .set_rates(&w.usdc, &900_000_000_000, &1_000_000_000_000);
    w.exit("alice", 100 * UNIT).unwrap();
    assert_eq!(w.v().book().total_shares, 0);
    assert_eq!(w.deposit("bob", USDC, 100 * UNIT), Ok(100 * UNIT));
}

#[test]
fn any_active_member_stops_the_agent_and_nobody_else_does() {
    let w = group(mode::USDC_ONLY);
    let eve = w.addr("eve");
    assert_eq!(outcome(w.m().try_pause(&eve)), Err("NotMember"));
    assert_eq!(outcome(w.m().try_revoke_agent(&eve)), Err("NotMember"));
    // No shares, no balance.
    w.m().pause(&w.addr("dave"));
    assert_eq!(w.deposit("alice", USDC, UNIT), Err("Paused"));
}

/// Alice to carol adopt terms without dave, who holds one stroop-sized share and never answers.
fn without_dave(w: &World) -> Terms {
    let mut t = Terms::new(mode::USDC_ONLY);
    t.members = ["alice", "bob", "carol"].map(String::from).to_vec();
    w.propose("alice", "mandate-2", &t, w.now() + 20 * 86_400)
        .unwrap();
    for m in &t.members {
        w.m().approve(&w.addr(m), &w.hash("mandate-2"));
    }
    t
}

#[test]
fn a_former_holder_with_dust_delays_new_terms_seven_days_and_no_longer() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.deposit("dave", USDC, UNIT).unwrap();
    // While she is still active, her signature is needed however long it takes.
    let start = w.now();
    without_dave(&w);
    let activate = |w: &World| outcome(w.m().try_activate(&w.hash("mandate-2")));
    w.at(start + 10 * 86_400);
    w.feeds(PRICE, PRICE, 60, 600);
    assert_eq!(activate(&w), Err("MissingApproval"));
    // She leaves all but dust in the next terms' vote and is removed with her own signature.
    w.m().approve(&w.addr("dave"), &w.hash("mandate-2"));
    activate(&w).unwrap();

    // Now a former holder: terms after that pass seven days after the proposal without her.
    let t = without_dave(&w);
    assert_eq!(t.members.len(), 3);
    let proposed = w.now();
    assert_eq!(activate(&w), Err("HolderWait"));
    w.at(proposed + 7 * 86_400 - 1);
    assert_eq!(activate(&w), Err("HolderWait"));
    w.at(proposed + 7 * 86_400);
    activate(&w).unwrap();
    // She never loses the price-free exit, and cannot stop the group.
    assert_eq!(outcome(w.m().try_pause(&w.addr("dave"))), Err("NotMember"));
    assert_eq!(w.exit("dave", UNIT), Ok((UNIT, 0)));
}

#[test]
fn a_holder_is_never_removed_or_paid_out_without_their_signature() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.deposit("dave", USDC, 100 * UNIT).unwrap();
    without_dave(&w);
    w.at(w.now() + 19 * 86_400);
    assert_eq!(
        outcome(w.m().try_activate(&w.hash("mandate-2"))),
        Err("MissingApproval")
    );
    assert_eq!(
        outcome(w.v().try_pay_out_former(&w.addr("alice"), &w.addr("dave"))),
        Err("NotFormerHolder")
    );
}

fn intent(w: &World, member: &str, receiver: &str, nonce: &BytesN<32>, min: i128) -> Intent {
    use soroban_sdk::xdr::ToXdr;
    let (member, receiver): (Address, Address) = (w.addr(member), w.addr(receiver));
    let mut b = member.clone().to_xdr(&w.env);
    b.append(&receiver.clone().to_xdr(&w.env));
    b.append(&nonce.clone().into());
    Intent {
        id: w.env.crypto().sha256(&b).into(),
        member,
        receiver,
        max_amount: 100 * UNIT,
        min_shares: min,
        mandate_hash: w.hash("mandate-1"),
        expires_at: w.now() + 1_000,
    }
}

#[test]
fn an_intent_id_cannot_be_taken_and_is_used_once() {
    let w = group(mode::USDC_ONLY);
    let nonce = w.key();
    let honest = intent(&w, "alice", "receiver", &nonce, 90 * UNIT);
    // Bob takes her id for himself, or for another receiver.
    let mut stolen = honest.clone();
    stolen.member = w.addr("bob");
    assert_eq!(
        outcome(w.v().try_register_intent(&stolen, &nonce, &(90 * UNIT))),
        Err("IntentMismatch")
    );
    // A smallest arrival the share minimum would refuse is not registered.
    assert_eq!(
        outcome(w.v().try_register_intent(&honest, &nonce, &(89 * UNIT))),
        Err("MinShares")
    );
    w.v().register_intent(&honest, &nonce, &(90 * UNIT));
    assert_eq!(
        outcome(w.v().try_register_intent(&honest, &nonce, &(90 * UNIT))),
        Err("IntentExists")
    );
    w.mint(USDC, &honest.receiver, 500 * UNIT);
    let from =
        |who: &Address, amount: i128| outcome(w.v().try_deposit_from(who, &honest.id, &amount));
    assert_eq!(from(&w.addr("bob"), 90 * UNIT), Err("IntentMismatch"));
    assert_eq!(from(&honest.receiver, 101 * UNIT), Err("BadAmount"));
    assert_eq!(from(&honest.receiver, 90 * UNIT), Ok(90 * UNIT));
    assert_eq!(from(&honest.receiver, 90 * UNIT), Err("IntentUsed"));
    assert_eq!(w.v().shares(&honest.member), 90 * UNIT);
    assert!(!w.v().intent_live(&honest.id));
}

#[test]
fn an_operation_is_never_applied_twice() {
    let w = group(mode::USDC_ONLY);
    let alice = w.addr("alice");
    let (id, legs): (BytesN<32>, Vec<Leg>) = (w.key(), Vec::new(&w.env));
    let dep = || {
        outcome(w.v().try_deposit(
            &alice,
            &alice,
            &USDC,
            &(10 * UNIT),
            &0,
            &w.hash("mandate-1"),
            &(w.now() + 100),
            &id,
            &false,
        ))
    };
    dep().unwrap();
    assert_eq!(dep(), Err("OpUsed"));
    assert_eq!(
        outcome(w.v().try_redeem_in_kind(&alice, &UNIT, &0, &0, &legs, &id)),
        Err("OpUsed")
    );
}
