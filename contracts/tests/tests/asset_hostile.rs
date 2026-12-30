//! A token or pool that lies. The vault counts what actually moved and refuses the rest.

use asset_common::*;
use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, MuxedAddress, Vec};
use sync_asset_vault::{AssetVaultClient, Leg};
use sync_tests::UNIT;

use crate::asset_exits::group;
use crate::asset_world::*;

const HONEST: u32 = 0;
/// The receiver gets one atom less than was sent.
const KEEPS_A_FEE: u32 = 1;
/// The sender is charged one atom more than was sent.
const CHARGES_EXTRA: u32 = 2;
/// Reports success and moves nothing.
const MOVES_NOTHING: u32 = 3;
/// Calls the vault again from inside the transfer.
const REENTERS: u32 = 4;

#[contracttype]
enum Key {
    Mode,
    Target,
    Held(Address),
}

#[contract]
pub struct HostileToken;

#[contractimpl]
impl HostileToken {
    pub fn set(env: Env, mode_: u32, target: Address) {
        env.storage().instance().set(&Key::Mode, &mode_);
        env.storage().instance().set(&Key::Target, &target);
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
            AssetVaultClient::new(&env, &target).keep_alive();
        }
        let out = amount + i128::from(mode_ == CHARGES_EXTRA);
        // As a real token, the honest one does not overdraw.
        assert!(mode_ != HONEST || Self::balance(env.clone(), from.clone()) >= out);
        let in_ = amount - i128::from(mode_ == KEEPS_A_FEE);
        Self::mint(env.clone(), from, -out);
        Self::mint(env, to.address(), in_);
    }
}

/// A group whose USDC turns hostile after alice has put money in.
fn hostile(mode_: u32) -> World {
    let w = group(mode::USDC_ONLY);
    w.env.register_at(&w.usdc, HostileToken, ());
    let t = HostileTokenClient::new(&w.env, &w.usdc);
    for m in ["alice", "bob"] {
        t.mint(&w.addr(m), &(1_000 * UNIT));
    }
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    t.set(&mode_, &w.vault);
    w
}

#[test]
fn the_honest_stand_in_works_so_the_refusals_mean_something() {
    let w = hostile(HONEST);
    assert_eq!(w.deposit("bob", USDC, 10 * UNIT), Ok(10 * UNIT));
    assert_eq!(w.exit("alice", 10 * UNIT), Ok((10 * UNIT, 0)));
}

#[test]
fn a_token_that_moves_the_wrong_amount_mints_and_burns_nothing() {
    for mode_ in [KEEPS_A_FEE, CHARGES_EXTRA, MOVES_NOTHING] {
        let w = hostile(mode_);
        // Charging the payer extra leaves the vault with the right amount: that deposit is honest to
        // everyone else in the group, so only the other two are refused.
        if mode_ != CHARGES_EXTRA {
            assert_eq!(w.deposit("bob", USDC, 10 * UNIT), Err("TransferMismatch"));
            assert_eq!(w.v().shares(&w.addr("bob")), 0);
        }
        // Paying out: a fee kept on the way out is the member's loss with this token, never the others'.
        if mode_ != KEEPS_A_FEE {
            assert_eq!(w.exit("alice", 10 * UNIT), Err("TransferMismatch"));
            assert_eq!(w.v().shares(&w.addr("alice")), 100 * UNIT);
        }
    }
}

#[test]
fn a_token_cannot_call_back_into_the_vault() {
    let w = hostile(REENTERS);
    assert!(w.deposit("bob", USDC, 10 * UNIT).is_err());
    assert!(w.exit("alice", 10 * UNIT).is_err());
    assert_eq!(w.v().shares(&w.addr("alice")), 100 * UNIT);
    assert_eq!(w.v().shares(&w.addr("bob")), 0);
}

#[test]
fn a_pool_that_takes_or_gives_another_amount_changes_nothing() {
    for amount in [1, 49 * UNIT, 51 * UNIT] {
        let w = group(mode::USDC_ONLY);
        w.deposit("alice", USDC, 100 * UNIT).unwrap();
        w.pool("p").set_pull_override(&amount);
        assert!(w.supply("p", USDC, 50 * UNIT).is_err());
        assert_eq!(w.balance(USDC, &w.vault), 100 * UNIT);
        assert_eq!(w.b_tokens("p", USDC), 0);
    }
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.supply("p", USDC, 80 * UNIT).unwrap();
    w.pool("p").set_push_override(&UNIT);
    let lent = w.b_tokens("p", USDC);
    let t = w.ticket(action::WITHDRAW, &w.pools["p"], USDC, 40 * UNIT);
    assert_eq!(w.exec(&t), Err("MinEffect"));
    // Nor can the ticket say it would accept less.
    for accepted in [0, 1, 40 * UNIT - 1] {
        let mut lenient = t.clone();
        lenient.min_effect = accepted;
        assert_eq!(w.exec(&lenient), Err("MinEffect"));
    }
    assert_eq!(w.b_tokens("p", USDC), lent);
    // The exit does not accept the short payment either: the shares stay with their owner unless the
    // member names the leg.
    let alice = w.addr("alice");
    assert!(w.exit("alice", 100 * UNIT).is_err());
    assert_eq!(w.v().shares(&alice), 100 * UNIT);
    let forfeit = Vec::from_array(&w.env, [Leg::Pool(w.pools["p"].clone(), USDC)]);
    assert_eq!(
        w.v()
            .redeem_in_kind(&alice, &(100 * UNIT), &0, &0, &forfeit, &w.key()),
        (20 * UNIT, 0)
    );
}
