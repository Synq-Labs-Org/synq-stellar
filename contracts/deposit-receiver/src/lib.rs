#![no_std]
//! Holds the funds of exactly one referenced deposit. They can only reach the bound vault (as the bound
//! member's shares) or the fixed recovery address. No admin.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, token, vec, Address, BytesN, Env, IntoVal,
};
use sync_common::{bump_instance, get, put, VaultClient};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    AlreadyFinalized = 401,
    NoIntent = 402,
    IntentMismatch = 403,
    Empty = 404,
    NotRecoverable = 405,
    NotInitialized = 406,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub vault: Address,
    pub asset: Address,
    pub intent_id: BytesN<32>,
    pub member: Address,
    pub recovery: Address,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Finalized,
}

#[contractevent]
pub struct Finalized {
    #[topic]
    pub intent_id: BytesN<32>,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent]
pub struct Recovered {
    #[topic]
    pub intent_id: BytesN<32>,
    pub amount: i128,
}

fn config(env: &Env) -> Config {
    bump_instance(env);
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
}

fn finalized(env: &Env) -> bool {
    get(env, &Key::Finalized).unwrap_or(false)
}

#[contract]
pub struct DepositReceiver;

#[contractimpl]
impl DepositReceiver {
    pub fn __constructor(
        env: Env,
        vault: Address,
        asset: Address,
        intent_id: BytesN<32>,
        member: Address,
        recovery: Address,
    ) {
        let cfg = Config {
            vault,
            asset,
            intent_id,
            member,
            recovery,
        };
        env.storage().instance().set(&Key::Config, &cfg);
        bump_instance(&env);
    }

    /// Permissionless, once. Returns the shares minted to the member.
    pub fn finalize(env: Env) -> i128 {
        let cfg = config(&env);
        if finalized(&env) {
            panic_with_error!(&env, Error::AlreadyFinalized);
        }
        let vault = VaultClient::new(&env, &cfg.vault);
        let intent = vault
            .intent(&cfg.intent_id)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoIntent));
        let me = env.current_contract_address();
        if intent.receiver != me || intent.member != cfg.member {
            panic_with_error!(&env, Error::IntentMismatch);
        }
        let amount = token::Client::new(&env, &cfg.asset)
            .balance(&me)
            .min(intent.max_amount);
        if amount <= 0 {
            panic_with_error!(&env, Error::Empty);
        }
        put(&env, &Key::Finalized, &true);
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: cfg.asset.clone(),
                    fn_name: symbol_short!("transfer"),
                    args: (me.clone(), cfg.vault.clone(), amount).into_val(&env),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        let shares = vault.deposit_from(&me, &cfg.intent_id, &amount);
        Finalized {
            intent_id: cfg.intent_id,
            amount,
            shares,
        }
        .publish(&env);
        shares
    }

    /// Permissionless. Pays the whole balance to the fixed recovery address once the intent can no
    /// longer consume it.
    pub fn recover(env: Env) -> i128 {
        let cfg = config(&env);
        let me = env.current_contract_address();
        if !finalized(&env) {
            let vault = VaultClient::new(&env, &cfg.vault);
            let usable = match vault.intent(&cfg.intent_id) {
                Some(i) => {
                    i.receiver == me && i.member == cfg.member && vault.intent_live(&cfg.intent_id)
                }
                None => false,
            };
            if usable {
                panic_with_error!(&env, Error::NotRecoverable);
            }
        }
        let client = token::Client::new(&env, &cfg.asset);
        let amount = client.balance(&me);
        if amount <= 0 {
            panic_with_error!(&env, Error::Empty);
        }
        client.transfer(&me, &cfg.recovery, &amount);
        Recovered {
            intent_id: cfg.intent_id,
            amount,
        }
        .publish(&env);
        amount
    }
}
