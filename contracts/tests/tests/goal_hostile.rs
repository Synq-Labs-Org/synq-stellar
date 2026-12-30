//! A coin or a "vault" that lies or calls back.

use asset_common::mode;
use soroban_sdk::{
    contract, contractimpl, contracttype, Address, BytesN, Env, MuxedAddress, Val, Vec,
};
use sync_goal_vault::GoalVaultClient;
use sync_tests::UNIT;

use crate::goal_world::*;

const HONEST: u32 = 0;
const KEEPS_A_FEE: u32 = 1;
const CHARGES_EXTRA: u32 = 2;
const MOVES_NOTHING: u32 = 3;
const REENTERS: u32 = 4;

#[contracttype]
enum Key {
    Mode,
    Target,
    Goal,
    Held(Address),
}

#[contract]
pub struct Coin;

#[contractimpl]
impl Coin {
    pub fn set(env: Env, mode_: u32, target: Address, goal: BytesN<32>) {
        env.storage().instance().set(&Key::Mode, &mode_);
        env.storage().instance().set(&Key::Target, &target);
        env.storage().instance().set(&Key::Goal, &goal);
    }
    pub fn mint(env: Env, to: Address, amount: i128) {
        let held = Self::balance(env.clone(), to.clone());
        env.storage()
            .persistent()
            .set(&Key::Held(to), &(held + amount));
    }
    pub fn decimals(_env: Env) -> u32 {
        7
    }
    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&Key::Held(id)).unwrap_or(0)
    }
    pub fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
        from.require_auth();
        let mode_: u32 = env.storage().instance().get(&Key::Mode).unwrap_or(HONEST);
        if mode_ == MOVES_NOTHING {
            return;
        }
        if mode_ == REENTERS {
            let target: Address = env.storage().instance().get(&Key::Target).unwrap();
            let id: BytesN<32> = env.storage().instance().get(&Key::Goal).unwrap();
            GoalVaultClient::new(&env, &target).pay(&id);
        }
        let out = amount + i128::from(mode_ == CHARGES_EXTRA);
        let in_ = amount - i128::from(mode_ == KEEPS_A_FEE);
        Self::mint(env.clone(), from, -out);
        Self::mint(env, to.address(), in_);
    }
}

#[test]
fn a_coin_that_lies_moves_nothing_through_the_goal() {
    for mode_ in [KEEPS_A_FEE, CHARGES_EXTRA, MOVES_NOTHING, REENTERS] {
        let g = G::new(mode::USDC_ONLY);
        let coin = g.w.env.register(Coin, ());
        let c = CoinClient::new(&g.w.env, &coin);
        let mut t = g.terms(100 * UNIT, 1);
        t.token = coin.clone();
        let id = g.create(&t).unwrap();
        for who in ["alice", "bob"] {
            c.mint(&g.w.addr(who), &(100 * UNIT));
        }
        g.give("alice", &id, 100 * UNIT).unwrap();
        c.set(&mode_, &g.at, &id);
        // Outgoing money is measured on this contract's balance: a coin that keeps a fee from the
        // receiver is the signers' choice of coin, and costs no other goal anything.
        if mode_ != KEEPS_A_FEE {
            assert!(g.pay(&id).is_err(), "pay {mode_}");
            g.w.at(g.w.now() + WEEK + 1);
            assert!(g.take("alice", &id, UNIT).is_err(), "take {mode_}");
            assert_eq!(
                (g.raised(&id), g.given(&id, "alice")),
                (100 * UNIT, 100 * UNIT)
            );
            assert_eq!(c.balance(&g.at), 100 * UNIT);
        }
        let other = g.create(&sync_goal_vault::Terms {
            salt: BytesN::from_array(&g.w.env, &[8; 32]),
            ..t.clone()
        });
        // Incoming money is measured here too; an extra charge on the giver is the coin's own affair.
        if mode_ != CHARGES_EXTRA {
            assert!(
                g.give("bob", &other.unwrap(), UNIT).is_err(),
                "give {mode_}"
            );
        }
    }
}

/// A hostile coin is its own goals' problem: the money of another coin's goals does not move.
#[test]
fn a_hostile_coin_cannot_spend_another_goals_money() {
    let g = G::new(mode::USDC_ONLY);
    let honest = g.open();
    g.give("alice", &honest, 50 * UNIT).unwrap();
    let coin = g.w.env.register(Coin, ());
    let mut t = g.terms(100 * UNIT, 2);
    t.token = coin.clone();
    let id = g.create(&t).unwrap();
    CoinClient::new(&g.w.env, &coin).mint(&g.w.addr("bob"), &(100 * UNIT));
    g.give("bob", &id, 100 * UNIT).unwrap();
    g.pay(&id).unwrap();
    assert_eq!((g.held(), g.raised(&honest)), (50 * UNIT, 50 * UNIT));
}

#[contracttype]
enum VaultKey {
    Goal,
    Id,
}

/// Calls the goal back from inside its "redemption".
#[contract]
pub struct FalseVault;

#[contractimpl]
impl FalseVault {
    pub fn set(env: Env, goal: Address, id: BytesN<32>) {
        env.storage().instance().set(&VaultKey::Goal, &goal);
        env.storage().instance().set(&VaultKey::Id, &id);
    }
    #[allow(clippy::too_many_arguments)]
    pub fn redeem_in_kind(
        env: Env,
        member: Address,
        _shares: i128,
        _min_first: i128,
        _min_second: i128,
        _forfeit: Vec<Val>,
        _op_id: BytesN<32>,
    ) {
        if let Some(goal) = env.storage().instance().get::<_, Address>(&VaultKey::Goal) {
            let id: BytesN<32> = env.storage().instance().get(&VaultKey::Id).unwrap();
            GoalVaultClient::new(&env, &goal).take_back(&member, &id, &1);
        }
    }
}

#[test]
fn a_false_vault_cannot_call_back_and_gets_no_more_than_the_amount() {
    let g = G::new(mode::USDC_ONLY);
    let id = g.open();
    g.give("alice", &id, 10 * UNIT).unwrap();
    let vault = g.w.env.register(FalseVault, ());
    let alice = g.w.addr("alice");
    let mine = g.usdc("alice");
    let call = || {
        g.c()
            .try_give_from_vault(&alice, &id, &UNIT, &vault, &1, &0, &0, &g.w.key())
    };
    FalseVaultClient::new(&g.w.env, &vault).set(&g.at, &id);
    assert!(call().is_err());
    assert_eq!((g.given(&id, "alice"), g.usdc("alice")), (10 * UNIT, mine));
    // One that redeems nothing: the goal takes the amount from the member, and no more.
    let quiet = g.w.env.register(FalseVault, ());
    g.c()
        .give_from_vault(&alice, &id, &UNIT, &quiet, &1, &0, &0, &g.w.key());
    assert_eq!(
        (g.given(&id, "alice"), g.usdc("alice")),
        (11 * UNIT, mine - UNIT)
    );
}
