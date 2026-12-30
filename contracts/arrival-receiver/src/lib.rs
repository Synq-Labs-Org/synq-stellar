#![no_std]
//! Holds the minted USDC of exactly one personal or invoice arrival. The recipient, recovery address,
//! claim id, amount bounds and expiry are fixed at construction. Finalize and recover are permissionless
//! and never take an address or amount argument. No admin, owner, upgrade, sweep or pause.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    xdr::ToXdr, Address, BytesN, Env,
};
use sync_common::{bump_instance, get, put};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    BadAmount = 801,
    MinAboveMax = 802,
    ExpiryNotFuture = 803,
    RecipientForbidden = 804,
    RecoveryForbidden = 805,
    AlreadyFinalized = 806,
    Expired = 807,
    BelowMinimum = 808,
    NotRecoverable = 809,
    Empty = 810,
    NotInitialized = 811,
    Reentrant = 812,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub asset: Address,
    pub recipient: Address,
    pub claim_id: BytesN<32>,
    pub min_amount: i128,
    pub max_amount: i128,
    pub recovery: Address,
    pub expires_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Finalized,
    Busy,
}

#[contractevent]
pub struct Finalized {
    #[topic]
    pub claim_id: BytesN<32>,
    pub amount: i128,
    pub recipient: Address,
}

#[contractevent]
pub struct Recovered {
    #[topic]
    pub claim_id: BytesN<32>,
    pub amount: i128,
    pub recovery: Address,
}

fn load_config(env: &Env) -> Config {
    bump_instance(env);
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
}

fn is_finalized_raw(env: &Env) -> bool {
    get::<_, bool>(env, &Key::Finalized).unwrap_or(false)
}

/// Marks the call as inside a token interaction; a re-entrant call is refused.
fn enter(env: &Env) {
    if get::<_, bool>(env, &Key::Busy).unwrap_or(false) {
        panic_with_error!(env, Error::Reentrant);
    }
    put(env, &Key::Busy, &true);
}

fn leave(env: &Env) {
    env.storage().persistent().remove(&Key::Busy);
}

#[contract]
pub struct ArrivalReceiver;

#[contractimpl]
impl ArrivalReceiver {
    pub fn __constructor(
        env: Env,
        asset: Address,
        recipient: Address,
        claim_id: BytesN<32>,
        min_amount: i128,
        max_amount: i128,
        recovery: Address,
        expires_at: u64,
    ) {
        if min_amount <= 0 || max_amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        if min_amount > max_amount {
            panic_with_error!(&env, Error::MinAboveMax);
        }
        if expires_at <= env.ledger().timestamp() {
            panic_with_error!(&env, Error::ExpiryNotFuture);
        }
        let me = env.current_contract_address();
        if recipient == me || recipient == asset {
            panic_with_error!(&env, Error::RecipientForbidden);
        }
        if recovery == me || recovery == asset {
            panic_with_error!(&env, Error::RecoveryForbidden);
        }
        env.storage().instance().set(
            &Key::Config,
            &Config {
                asset,
                recipient,
                claim_id,
                min_amount,
                max_amount,
                recovery,
                expires_at,
            },
        );
        bump_instance(&env);
    }

    /// The complete construction configuration, for the pre-burn and pre-finalize proofs.
    pub fn config(env: Env) -> Config {
        load_config(&env)
    }

    /// Hash of the canonical configuration tuple; the salt that fixes this receiver's address.
    pub fn salt(env: Env) -> BytesN<32> {
        let c = load_config(&env);
        env.crypto()
            .sha256(
                &(
                    c.asset,
                    c.recipient,
                    c.claim_id,
                    c.min_amount,
                    c.max_amount,
                    c.recovery,
                    c.expires_at,
                )
                    .to_xdr(&env),
            )
            .into()
    }

    pub fn is_finalized(env: Env) -> bool {
        is_finalized_raw(&env)
    }

    /// Permissionless, once, before `expires_at`. Sends at most `max_amount` to the fixed recipient.
    pub fn finalize(env: Env) -> i128 {
        let cfg = load_config(&env);
        enter(&env);
        if is_finalized_raw(&env) {
            panic_with_error!(&env, Error::AlreadyFinalized);
        }
        if env.ledger().timestamp() >= cfg.expires_at {
            panic_with_error!(&env, Error::Expired);
        }
        let me = env.current_contract_address();
        // State first: a hostile token may call back during balance or transfer.
        put(&env, &Key::Finalized, &true);
        let client = token::Client::new(&env, &cfg.asset);
        let balance = client.balance(&me);
        if balance < cfg.min_amount {
            panic_with_error!(&env, Error::BelowMinimum);
        }
        let amount = if balance > cfg.max_amount {
            cfg.max_amount
        } else {
            balance
        };
        client.transfer(&me, &cfg.recipient, &amount);
        leave(&env);
        Finalized {
            claim_id: cfg.claim_id,
            amount,
            recipient: cfg.recipient,
        }
        .publish(&env);
        amount
    }

    /// Permissionless. Pays the whole balance only to the fixed recovery address: everything after
    /// finalizing, everything at or after expiry, and excess above the maximum.
    pub fn recover(env: Env) -> i128 {
        let cfg = load_config(&env);
        enter(&env);
        if !is_finalized_raw(&env) && env.ledger().timestamp() < cfg.expires_at {
            panic_with_error!(&env, Error::NotRecoverable);
        }
        let me = env.current_contract_address();
        let client = token::Client::new(&env, &cfg.asset);
        let balance = client.balance(&me);
        if balance <= 0 {
            panic_with_error!(&env, Error::Empty);
        }
        client.transfer(&me, &cfg.recovery, &balance);
        leave(&env);
        Recovered {
            claim_id: cfg.claim_id,
            amount: balance,
            recovery: cfg.recovery,
        }
        .publish(&env);
        balance
    }
}
