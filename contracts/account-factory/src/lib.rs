#![no_std]
//! Creates passkey accounts at addresses that depend only on this contract and the passkey. The account
//! code and the passkey verifier are fixed at construction and every account starts with exactly one passkey
//! rule and no policy. Kept apart from the payment router so that replacing the router never moves an
//! address a member has already been given. No admin, no upgrade, no funds.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Bytes, BytesN, ContractExecutable, Env, Map, Val,
};
use sync_common::bump_instance;

/// Uncompressed P-256 public key, then the credential id. The account refuses more than 256 bytes.
const PUBLIC_KEY_LEN: u32 = 65;
const MAX_KEY_DATA: u32 = 256;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    BadKey = 601,
    NotInitialized = 602,
}

/// The signer type of the pinned smart account, as its constructor reads it.
#[contracttype]
#[derive(Clone)]
pub enum Signer {
    Delegated(Address),
    External(Address, Bytes),
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub account_code: BytesN<32>,
    pub verifier: Address,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
}

#[contractevent]
pub struct Created {
    #[topic]
    pub account: Address,
    pub key_hash: BytesN<32>,
}

fn read_config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
}

/// The salt of an account: the hash of its signer's key data.
fn salt(env: &Env, key_data: &Bytes) -> BytesN<32> {
    if key_data.len() <= PUBLIC_KEY_LEN
        || key_data.len() > MAX_KEY_DATA
        || key_data.get(0) != Some(4)
    {
        panic_with_error!(env, Error::BadKey);
    }
    env.crypto().sha256(key_data).into()
}

#[contract]
pub struct AccountFactory;

#[contractimpl]
impl AccountFactory {
    pub fn __constructor(env: Env, account_code: BytesN<32>, verifier: Address) {
        env.storage().instance().set(
            &Key::Config,
            &Config {
                account_code,
                verifier,
            },
        );
        bump_instance(&env);
    }

    pub fn config(env: Env) -> Config {
        read_config(&env)
    }

    /// Where the account of this passkey is, whether or not it exists yet.
    pub fn address_of(env: Env, key_data: Bytes) -> Address {
        let salt = salt(&env, &key_data);
        env.deployer()
            .with_current_contract(salt)
            .deployed_address()
    }

    /// Creates the account of this passkey, or does nothing if it exists. Needs no authorization: the
    /// result is controlled by the passkey alone, whoever pays for it. An account that already exists may
    /// have changed its own code or signers since; only its own signers can have done that.
    pub fn create(env: Env, key_data: Bytes) -> Address {
        let cfg = read_config(&env);
        let salt = salt(&env, &key_data);
        bump_instance(&env);
        let deployer = env.deployer().with_current_contract(salt.clone());
        let account = deployer.deployed_address();
        if account.executable().is_some() {
            return account;
        }
        let signers = soroban_sdk::vec![&env, Signer::External(cfg.verifier, key_data)];
        deployer.deploy_contract(
            ContractExecutable::Wasm(cfg.account_code),
            (signers, Map::<Address, Val>::new(&env)),
        );
        Created {
            account: account.clone(),
            key_hash: salt,
        }
        .publish(&env);
        account
    }
}
