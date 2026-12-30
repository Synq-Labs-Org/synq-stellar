//! What a goal does, call by call.

use asset_common::{mode, USDC};
use soroban_sdk::testutils::{
    storage::Persistent as _, Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _,
    IssuerFlags, Ledger as _,
};
use soroban_sdk::{token, vec, Address, BytesN, Event as _, IntoVal, Symbol, Vec};
use sync_goal_vault::{Gave, State, Terms};
use sync_tests::UNIT;

use crate::asset_world::account;
use crate::goal_world::*;

fn group() -> G {
    G::new(mode::USDC_ONLY)
}

#[test]
fn a_full_goal_pays_the_payee_once_and_nothing_comes_back() {
    let g = group();
    let id = g.open();
    let before = g.usdc("alice");
    g.give("alice", &id, 60 * UNIT).unwrap();
    assert_eq!(g.pay(&id), Err("NotFull"));
    g.give("bob", &id, 40 * UNIT).unwrap();
    assert_eq!(g.c().goal(&id).unwrap().full_at, g.w.now());
    g.w.env.set_auths(&[]);
    g.pay(&id).unwrap();
    assert_eq!((g.usdc("payee"), g.held()), (100 * UNIT, 0));
    assert_eq!(g.c().goal(&id).unwrap().state, State::Paid);
    g.w.env.mock_all_auths();
    assert_eq!(g.pay(&id), Err("NotOpen"));
    assert_eq!(g.take("alice", &id, 1), Err("NotOpen"));
    assert_eq!(g.cancel(&id), Err("NotOpen"));
    assert_eq!(g.give("carol", &id, 1), Err("NotOpen"));
    g.w.at(g.w.now() + 60 * DAY);
    assert_eq!(g.send_back(&id, "alice"), Err("NotOpen"));
    assert_eq!(g.usdc("alice"), before - 60 * UNIT);
}

#[test]
fn a_missed_goal_returns_to_each_their_own_without_a_signature() {
    let g = group();
    let id = g.open();
    let (a, b) = (g.usdc("alice"), g.usdc("bob"));
    g.give("alice", &id, 30 * UNIT).unwrap();
    g.give("bob", &id, 20 * UNIT).unwrap();
    let deadline = g.c().goal(&id).unwrap().terms.deadline;
    // The deadline second is still inside the goal.
    g.w.at(deadline);
    assert_eq!(g.send_back(&id, "alice"), Err("NotMissed"));
    g.give("carol", &id, UNIT).unwrap();
    g.w.at(deadline + 1);
    assert_eq!(g.give("carol", &id, UNIT), Err("DeadlinePassed"));
    assert_eq!(g.pay(&id), Err("NotFull"));
    g.w.env.set_auths(&[]);
    g.send_back(&id, "alice").unwrap();
    assert_eq!(g.send_back(&id, "alice"), Err("NotEnough"));
    assert_eq!(g.send_back(&id, "dave"), Err("NotEnough"));
    g.send_back(&id, "bob").unwrap();
    g.send_back(&id, "carol").unwrap();
    assert_eq!((g.usdc("alice"), g.usdc("bob"), g.held()), (a, b, 0));
    assert_eq!(g.raised(&id), 0);
}

#[test]
fn a_full_goal_is_held_for_seven_days_to_the_second() {
    let g = group();
    let id = g.open();
    g.give("alice", &id, 100 * UNIT).unwrap();
    let full = g.w.now();
    for at in [full, full + WEEK] {
        g.w.at(at);
        assert_eq!(g.take("alice", &id, 1), Err("Committed"));
        assert_eq!(g.send_back(&id, "alice"), Err("NotMissed"));
    }
    g.w.at(full + WEEK + 1);
    g.take("alice", &id, UNIT).unwrap();
    let goal = g.c().goal(&id).unwrap();
    assert_eq!((goal.full_at, goal.raised), (0, 99 * UNIT));
    assert_eq!(g.pay(&id), Err("NotFull"));
    // Filled again, it is held again.
    g.give("bob", &id, UNIT).unwrap();
    assert_eq!(g.take("alice", &id, 1), Err("Committed"));
    g.pay(&id).unwrap();
}

#[test]
fn a_goal_full_in_time_may_be_paid_after_its_deadline() {
    let g = group();
    let id = g.open();
    g.w.at(g.c().goal(&id).unwrap().terms.deadline);
    g.give("bob", &id, 100 * UNIT).unwrap();
    g.w.at(g.w.now() + 30 * DAY);
    assert_eq!(g.send_back(&id, "bob"), Err("NotMissed"));
    g.pay(&id).unwrap();
}

#[test]
fn only_exact_amounts_up_to_the_target_from_members() {
    let g = group();
    let id = g.open();
    assert_eq!(g.give("dave", &id, UNIT), Err("NotMember"));
    assert_eq!(g.give("alice", &id, 0), Err("BadAmount"));
    assert_eq!(g.give("alice", &id, -1), Err("BadAmount"));
    assert_eq!(g.give("alice", &id, 100 * UNIT + 1), Err("OverTarget"));
    // Two people after the last part: the second is refused and keeps their money.
    g.give("alice", &id, 90 * UNIT).unwrap();
    let carol = g.usdc("carol");
    g.give("bob", &id, 10 * UNIT).unwrap();
    assert_eq!(g.give("carol", &id, 10 * UNIT), Err("OverTarget"));
    assert_eq!(g.usdc("carol"), carol);
    assert_eq!(g.take("alice", &id, UNIT), Err("Committed"));
    assert_eq!(g.take("carol", &id, UNIT), Err("Committed"));
    let other = BytesN::from_array(&g.w.env, &[9; 32]);
    assert_eq!(g.give("alice", &other, UNIT), Err("NoGoal"));
    assert_eq!(g.pay(&other), Err("NoGoal"));
}

#[test]
fn take_back_gives_no_more_than_was_given() {
    let g = group();
    let id = g.open();
    g.give("alice", &id, 10 * UNIT).unwrap();
    g.give("bob", &id, 10 * UNIT).unwrap();
    assert_eq!(g.take("alice", &id, 10 * UNIT + 1), Err("NotEnough"));
    assert_eq!(g.take("carol", &id, 1), Err("NotEnough"));
    assert_eq!(g.take("alice", &id, 0), Err("BadAmount"));
    assert_eq!(g.take("alice", &id, -5), Err("BadAmount"));
    g.take("alice", &id, 10 * UNIT).unwrap();
    assert_eq!((g.given(&id, "alice"), g.raised(&id)), (0, 10 * UNIT));
    assert_eq!(g.take("alice", &id, 1), Err("NotEnough"));
}

#[test]
fn a_cancelled_goal_returns_everything_even_when_full() {
    let g = group();
    let id = g.open();
    let (a, b) = (g.usdc("alice"), g.usdc("bob"));
    g.give("alice", &id, 70 * UNIT).unwrap();
    g.give("bob", &id, 30 * UNIT).unwrap();
    g.cancel(&id).unwrap();
    assert_eq!(g.cancel(&id), Err("NotOpen"));
    assert_eq!(g.pay(&id), Err("NotOpen"));
    assert_eq!(g.give("carol", &id, 1), Err("NotOpen"));
    g.take("alice", &id, 70 * UNIT).unwrap();
    g.send_back(&id, "bob").unwrap();
    assert_eq!((g.usdc("alice"), g.usdc("bob"), g.held()), (a, b, 0));
}

#[test]
fn a_payee_that_cannot_receive_never_keeps_anyone_out_of_their_money() {
    // Frozen by the issuer, a G account that does not exist, and the same one without a trustline.
    for frozen in [true, false] {
        let g = group();
        let mut t = g.terms(100 * UNIT, 1);
        if !frozen {
            t.payee = account(&g.w.env, 0x55);
        }
        let id = g.create(&t).unwrap();
        g.give("alice", &id, 100 * UNIT).unwrap();
        if frozen {
            g.w.block(&g.w.addr("payee"));
        }
        assert!(g.pay(&id).is_err());
        assert_eq!(g.c().goal(&id).unwrap().state, State::Open);
        assert_eq!(g.take("alice", &id, UNIT), Err("Committed"));
        g.w.at(g.w.now() + WEEK + 1);
        g.take("alice", &id, 100 * UNIT).unwrap();
        assert_eq!(g.held(), 0);
    }
}

#[test]
fn a_frozen_member_holds_up_nobody_else() {
    let g = group();
    let id = g.open();
    g.give("alice", &id, 10 * UNIT).unwrap();
    g.give("bob", &id, 10 * UNIT).unwrap();
    g.cancel(&id).unwrap();
    g.w.block(&g.w.addr("alice"));
    assert!(g.send_back(&id, "alice").is_err());
    assert_eq!(g.given(&id, "alice"), 10 * UNIT);
    g.send_back(&id, "bob").unwrap();
    g.w.unblock(&g.w.addr("alice"));
    g.send_back(&id, "alice").unwrap();
}

#[test]
fn a_payee_who_is_a_member_is_paid_only_the_target() {
    let g = group();
    let mut t = g.terms(100 * UNIT, 1);
    t.payee = g.w.addr("bob");
    let id = g.create(&t).unwrap();
    let (a, b) = (g.usdc("alice"), g.usdc("bob"));
    g.give("alice", &id, 75 * UNIT).unwrap();
    g.give("bob", &id, 25 * UNIT).unwrap();
    g.pay(&id).unwrap();
    assert_eq!(
        (g.usdc("alice"), g.usdc("bob")),
        (a - 75 * UNIT, b + 75 * UNIT)
    );
}

#[test]
fn terms_that_could_trap_money_are_refused() {
    let g = group();
    let bad = |change: &dyn Fn(&mut Terms)| {
        let mut t = g.terms(100 * UNIT, 2);
        change(&mut t);
        g.create(&t).unwrap_err()
    };
    let env = g.w.env.clone();
    assert_eq!(bad(&|t| t.members = Vec::new(&env)), "BadMembers");
    assert_eq!(
        bad(&|t| t.members = g.addrs(&["bob", "carol"])),
        "BadMembers"
    );
    assert_eq!(
        bad(&|t| t.members = g.addrs(&["alice", "bob", "bob"])),
        "BadMembers"
    );
    assert_eq!(
        bad(&|t| {
            t.members = g.addrs(&["alice"]);
            for _ in 0..16 {
                t.members.push_back(Address::generate(&env));
            }
        }),
        "BadMembers"
    );
    assert_eq!(bad(&|t| t.payee = g.at.clone()), "BadPayee");
    assert_eq!(bad(&|t| t.payee = g.w.usdc.clone()), "BadPayee");
    assert_eq!(bad(&|t| t.target = 9_999), "BadTarget");
    assert_eq!(bad(&|t| t.target = -1), "BadTarget");
    let now = g.w.now();
    assert_eq!(bad(&|t| t.deadline = now), "BadDeadline");
    assert_eq!(bad(&|t| t.deadline = now + 365 * DAY + 1), "BadDeadline");
    let t = g.terms(10_000, 3);
    g.create(&t).unwrap();
    assert_eq!(g.create(&t), Err("Exists"));
    let mut year = g.terms(100 * UNIT, 4);
    year.deadline = now + 365 * DAY;
    g.create(&year).unwrap();
}

/// What the client recomputes: every field of the terms changes the id.
#[test]
fn the_id_fixes_every_term() {
    let g = group();
    let t = g.terms(100 * UNIT, 1);
    let id = g.c().id_of(&t);
    assert_eq!(g.create(&t), Ok(id.clone()));
    let env = g.w.env.clone();
    let changes: [&dyn Fn(&mut Terms); 8] = [
        &|t| t.creator = g.w.addr("bob"),
        &|t| t.members = g.addrs(&["alice", "carol", "bob"]),
        &|t| t.token = g.w.xlm.clone(),
        &|t| t.payee = g.w.addr("dave"),
        &|t| t.target += 1,
        &|t| t.deadline += 1,
        &|t| t.note_hash = BytesN::from_array(&env, &[4; 32]),
        &|t| t.salt = BytesN::from_array(&env, &[4; 32]),
    ];
    for change in changes {
        let mut other = t.clone();
        change(&mut other);
        assert_ne!(g.c().id_of(&other), id);
    }
}

#[test]
fn sixteen_givers_fill_it_exactly() {
    let g = group();
    let names: std::vec::Vec<std::string::String> = (0..16).map(|i| format!("m{i}")).collect();
    let refs: std::vec::Vec<&str> = names.iter().map(|s| s.as_str()).collect();
    let mut t = g.terms(16 * UNIT, 1);
    t.members = g.addrs(&refs);
    t.creator = g.w.addr("m0");
    let id = g.create(&t).unwrap();
    for n in &names {
        g.w.mint(USDC, &g.w.addr(n), UNIT);
        g.give(n, &id, UNIT).unwrap();
    }
    g.c().keep_alive(&id);
    g.pay(&id).unwrap();
    assert_eq!(g.usdc("payee"), 16 * UNIT);
}

#[test]
fn the_largest_target_neither_overflows_nor_overfills() {
    let g = group();
    let token =
        g.w.env
            .register_stellar_asset_contract_v2(Address::generate(&g.w.env));
    let mint = token::StellarAssetClient::new(&g.w.env, &token.address());
    let mut t = g.terms(i128::MAX, 1);
    t.token = token.address();
    let id = g.create(&t).unwrap();
    mint.mint(&g.w.addr("alice"), &i128::MAX);
    g.give("alice", &id, i128::MAX - 1).unwrap();
    assert_eq!(g.give("alice", &id, 2), Err("OverTarget"));
    assert_eq!(g.give("alice", &id, i128::MAX), Err("OverTarget"));
    g.give("alice", &id, 1).unwrap();
    g.pay(&id).unwrap();
}

/// The issuer claws back a quarter. Goals of that coin share the loss by who comes last.
#[test]
fn a_clawback_leaves_the_last_to_leave_short() {
    let g = group();
    let sac =
        g.w.env
            .register_stellar_asset_contract_v2(Address::generate(&g.w.env));
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    sac.issuer().set_flag(IssuerFlags::ClawbackEnabledFlag);
    let coin = token::StellarAssetClient::new(&g.w.env, &sac.address());
    let mut first = g.terms(100 * UNIT, 1);
    first.token = sac.address();
    let mut second = first.clone();
    second.salt = BytesN::from_array(&g.w.env, &[2; 32]);
    let (one, two) = (g.create(&first).unwrap(), g.create(&second).unwrap());
    for who in ["alice", "bob"] {
        coin.mint(&g.w.addr(who), &(100 * UNIT));
    }
    g.give("alice", &one, 100 * UNIT).unwrap();
    g.give("bob", &two, 100 * UNIT - 1).unwrap();
    coin.clawback(&g.at, &(50 * UNIT));
    g.pay(&one).unwrap();
    // Bob's goal had its own money taken by the payment of the other: he is short, and stays booked.
    assert!(g.take("bob", &two, 100 * UNIT - 1).is_err());
    assert_eq!(g.given(&two, "bob"), 100 * UNIT - 1);
}

#[test]
fn entries_outlive_their_lifetime_and_are_never_read_as_nothing() {
    let g = group();
    let id = g.open();
    g.give("alice", &id, 10 * UNIT).unwrap();
    g.w.env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = 120_960;
        l.max_entry_ttl = 3_110_400;
        l.sequence_number += 1_000;
    });
    let ttls = || {
        g.w.env.as_contract(&g.at, || {
            let s = g.w.env.storage().persistent();
            let key = (
                Symbol::new(&g.w.env, "Given"),
                id.clone(),
                g.w.addr("alice"),
            );
            s.get_ttl(&key.into_val(&g.w.env) as &soroban_sdk::Val)
        })
    };
    g.w.env
        .ledger()
        .with_mut(|l| l.sequence_number += 100 * 17_280);
    let before = ttls();
    g.c().keep_alive(&id);
    assert!(ttls() > before && ttls() >= 119 * 17_280);
    g.w.env
        .ledger()
        .with_mut(|l| l.sequence_number += 2_000_000);
    assert_eq!(g.given(&id, "alice"), 10 * UNIT);
    g.take("alice", &id, 10 * UNIT).unwrap();
}

#[test]
fn every_change_says_which_goal_who_and_how_much() {
    let g = group();
    let id = g.open();
    g.give("alice", &id, UNIT).unwrap();
    let gave = Gave {
        id: id.clone(),
        member: g.w.addr("alice"),
        amount: UNIT,
    };
    assert!(g
        .w
        .env
        .events()
        .all()
        .filter_by_contract(&g.at)
        .events()
        .contains(&gave.to_xdr(&g.w.env, &g.at)));
}

/// The whole of what a member signs, for both ways of giving.
#[test]
fn a_member_signs_exactly_the_call_and_its_transfer() {
    let g = group();
    let id = g.open();
    let alice = g.w.addr("alice");
    g.w.deposit("alice", USDC, 50 * UNIT).unwrap();
    g.give("alice", &id, UNIT).unwrap();
    let env = &g.w.env;
    let transfer = |amount: i128| AuthorizedInvocation {
        function: AuthorizedFunction::Contract((
            g.w.usdc.clone(),
            Symbol::new(env, "transfer"),
            (alice.clone(), g.at.clone(), amount).into_val(env),
        )),
        sub_invocations: std::vec![],
    };
    assert_eq!(
        env.auths(),
        std::vec![(
            alice.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    g.at.clone(),
                    Symbol::new(env, "give"),
                    (alice.clone(), id.clone(), UNIT).into_val(env),
                )),
                sub_invocations: std::vec![transfer(UNIT)],
            }
        )]
    );
    let op = g.w.key();
    g.c().give_from_vault(
        &alice,
        &id,
        &(5 * UNIT),
        &g.w.vault,
        &(5 * UNIT),
        &(5 * UNIT),
        &0,
        &op,
    );
    let none: Vec<soroban_sdk::Val> = vec![env];
    let redeem = AuthorizedInvocation {
        function: AuthorizedFunction::Contract((
            g.w.vault.clone(),
            Symbol::new(env, "redeem_in_kind"),
            vec![
                env,
                alice.into_val(env),
                (5 * UNIT).into_val(env),
                (5 * UNIT).into_val(env),
                0_i128.into_val(env),
                none.into_val(env),
                op.into_val(env),
            ],
        )),
        sub_invocations: std::vec![],
    };
    assert_eq!(
        env.auths(),
        std::vec![(
            alice.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    g.at.clone(),
                    Symbol::new(env, "give_from_vault"),
                    vec![
                        env,
                        alice.into_val(env),
                        id.into_val(env),
                        (5 * UNIT).into_val(env),
                        g.w.vault.into_val(env),
                        (5 * UNIT).into_val(env),
                        (5 * UNIT).into_val(env),
                        0_i128.into_val(env),
                        op.into_val(env),
                    ],
                )),
                sub_invocations: std::vec![redeem, transfer(5 * UNIT)],
            }
        )]
    );
}
