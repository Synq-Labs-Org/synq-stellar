#![no_std]
//! Carries out one typed member action and collects its network fee in the same transaction: a payment, a
//! vault deposit, a deposit funded by somebody else, or an account's first payment. Everything that decides
//! where money may go is fixed at construction: the fee recipient, the tokens and the highest fee in each,
//! the code of the vault, mandate and authority, and the account factory. A receipt per payer and intent
//! refuses a second effect. No admin, no upgrade, no allowance, no custody, and no function that can move
//! this contract's own balance.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, symbol_short, token, xdr::ToXdr, Address, Bytes, BytesN, Env, Executable,
    Map, Symbol, Vec,
};
use sync_common::{bump_instance, MandateClient, NavQuote};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    Expired = 701,
    BadAmount = 702,
    BadToken = 703,
    FeeTooHigh = 704,
    Used = 705,
    BadVault = 706,
    BadRecipient = 707,
    BadParty = 708,
    BadConfig = 709,
    NotInitialized = 710,
}

#[contracttype]
#[derive(Clone)]
pub struct Config {
    pub fee_to: Address,
    /// Every token the router moves, with the highest fee it collects in it.
    pub fee_caps: Map<Address, i128>,
    pub vault_code: BytesN<32>,
    pub mandate_code: BytesN<32>,
    pub authority_code: BytesN<32>,
    pub factory: Address,
}

/// The fee, its expiry and the intent it belongs to. Signed with the rest of the call.
#[contracttype]
#[derive(Clone)]
pub struct Fee {
    pub token: Address,
    pub amount: i128,
    pub expires_ledger: u32,
    pub id: BytesN<32>,
}

/// The arguments of one vault deposit.
#[contracttype]
#[derive(Clone)]
pub struct Deposit {
    pub vault: Address,
    pub asset: Address,
    pub amount: i128,
    pub min_shares: i128,
    pub key: BytesN<32>,
    pub mandate_hash: BytesN<32>,
    pub deadline: u64,
    pub quote: NavQuote,
}

/// What an intent did. `request` is the hash of the action's name and arguments as XDR.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub request: BytesN<32>,
    pub ledger: u32,
    pub shares: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Receipt(Address, BytesN<32>),
}

#[contractevent]
pub struct Settled {
    #[topic]
    pub action: Symbol,
    /// Who paid the fee and, except when funding somebody else, the amount.
    #[topic]
    pub actor: Address,
    #[topic]
    pub id: BytesN<32>,
    /// The account that acted: `actor`, or the member who was funded.
    pub member: Address,
    /// The recipient or the vault.
    pub to: Address,
    pub asset: Address,
    pub amount: i128,
    pub fee_token: Address,
    pub fee: i128,
    /// Vault shares minted; zero for a payment.
    pub shares: i128,
}

#[contractclient(name = "VaultClient")]
pub trait Vault {
    #[allow(clippy::too_many_arguments)]
    fn deposit(
        env: Env,
        member: Address,
        amount: i128,
        min_shares: i128,
        key: BytesN<32>,
        mandate_hash: BytesN<32>,
        deadline: u64,
        quote: NavQuote,
    ) -> i128;
}

#[contractclient(name = "FactoryClient")]
pub trait Factory {
    fn create(env: Env, key_data: Bytes) -> Address;
}

#[contracttype]
pub struct VaultConfig {
    pub mandate: Address,
    pub authority: Address,
    pub asset: Address,
    pub max_quote_age_ledgers: u32,
    pub min_first_deposit: i128,
}

/// What one call did, for its receipt and its event.
struct Effect {
    action: Symbol,
    request: BytesN<32>,
    member: Address,
    to: Address,
    asset: Address,
    amount: i128,
    shares: i128,
}

fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

fn read_config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| fail(env, Error::NotInitialized))
}

/// An address that may give money or shares: not this contract, the fee recipient or one of `others`.
fn party(env: &Env, cfg: &Config, who: &Address, others: &[&Address]) {
    if who == &env.current_contract_address() || who == &cfg.fee_to || others.contains(&who) {
        fail(env, Error::BadParty);
    }
}

/// The fee is still valid and within its ceiling, and this payer has not used this intent. An archived
/// receipt is restored by the network before the call runs, never read as absent.
fn check(env: &Env, cfg: &Config, actor: &Address, fee: &Fee) {
    if env.ledger().sequence() > fee.expires_ledger {
        fail(env, Error::Expired);
    }
    let cap = cfg
        .fee_caps
        .get(fee.token.clone())
        .unwrap_or_else(|| fail(env, Error::BadToken));
    if fee.amount <= 0 {
        fail(env, Error::BadAmount);
    }
    if fee.amount > cap {
        fail(env, Error::FeeTooHigh);
    }
    if env
        .storage()
        .persistent()
        .has(&Key::Receipt(actor.clone(), fee.id.clone()))
    {
        fail(env, Error::Used);
    }
}

/// Collects the fee, records the receipt and publishes what happened.
///
/// The receipt keeps the network's minimum persistent lifetime and nobody has to extend it: once
/// archived it still refuses a repeat, because the network restores it before any call that names it.
fn settle(env: &Env, cfg: &Config, actor: Address, fee: Fee, effect: Effect) {
    token::Client::new(env, &fee.token).transfer(&actor, &cfg.fee_to, &fee.amount);
    env.storage().persistent().set(
        &Key::Receipt(actor.clone(), fee.id.clone()),
        &Receipt {
            request: effect.request,
            ledger: env.ledger().sequence(),
            shares: effect.shares,
        },
    );
    Settled {
        action: effect.action,
        actor,
        id: fee.id,
        member: effect.member,
        to: effect.to,
        asset: effect.asset,
        amount: effect.amount,
        fee_token: fee.token,
        fee: fee.amount,
        shares: effect.shares,
    }
    .publish(env);
}

fn send(env: &Env, cfg: &Config, token: &Address, from: &Address, to: &Address, amount: i128) {
    if !cfg.fee_caps.contains_key(token.clone()) {
        fail(env, Error::BadToken);
    }
    if amount <= 0 {
        fail(env, Error::BadAmount);
    }
    if to == from || to == &env.current_contract_address() || to == &cfg.factory {
        fail(env, Error::BadRecipient);
    }
    token::Client::new(env, token).transfer(from, to, &amount);
}

/// The code of the vault, of its mandate and of its authority, that the mandate is this vault's, and the
/// asset. With the three codes pinned, a vault only takes a deposit from a member who approved its terms.
fn check_vault(env: &Env, cfg: &Config, d: &Deposit) {
    let runs =
        |a: &Address, code: &BytesN<32>| a.executable() == Some(Executable::Wasm(code.clone()));
    if !runs(&d.vault, &cfg.vault_code) {
        fail(env, Error::BadVault);
    }
    let v: VaultConfig = env.invoke_contract(&d.vault, &Symbol::new(env, "config"), Vec::new(env));
    if !runs(&v.mandate, &cfg.mandate_code) || !runs(&v.authority, &cfg.authority_code) {
        fail(env, Error::BadVault);
    }
    let named = MandateClient::new(env, &v.mandate)
        .active()
        .map(|a| a.params.vault);
    if named.as_ref() != Some(&d.vault) {
        fail(env, Error::BadVault);
    }
    if v.asset != d.asset || !cfg.fee_caps.contains_key(v.asset) {
        fail(env, Error::BadToken);
    }
}

fn into_vault(env: &Env, member: &Address, d: &Deposit) -> i128 {
    VaultClient::new(env, &d.vault).deposit(
        member,
        &d.amount,
        &d.min_shares,
        &d.key,
        &d.mandate_hash,
        &d.deadline,
        &d.quote,
    )
}

/// `member` has authorized the call; pays and settles.
#[allow(clippy::too_many_arguments)]
fn payment(
    env: &Env,
    cfg: &Config,
    action: Symbol,
    request: BytesN<32>,
    member: Address,
    token: Address,
    to: Address,
    amount: i128,
    fee: Fee,
) {
    check(env, cfg, &member, &fee);
    send(env, cfg, &token, &member, &to, amount);
    let effect = Effect {
        action,
        request,
        member: member.clone(),
        to,
        asset: token,
        amount,
        shares: 0,
    };
    settle(env, cfg, member, fee, effect);
}

#[contract]
pub struct PaymentRouter;

#[contractimpl]
impl PaymentRouter {
    pub fn __constructor(
        env: Env,
        fee_to: Address,
        fee_caps: Map<Address, i128>,
        vault_code: BytesN<32>,
        mandate_code: BytesN<32>,
        authority_code: BytesN<32>,
        factory: Address,
    ) {
        let me = env.current_contract_address();
        if fee_caps.is_empty()
            || fee_caps.values().iter().any(|cap| cap <= 0)
            || fee_to == me
            || fee_to == factory
        {
            fail(&env, Error::BadConfig);
        }
        env.storage().instance().set(
            &Key::Config,
            &Config {
                fee_to,
                fee_caps,
                vault_code,
                mandate_code,
                authority_code,
                factory,
            },
        );
        bump_instance(&env);
    }

    pub fn config(env: Env) -> Config {
        read_config(&env)
    }

    /// What `actor`'s intent did, if it did anything.
    pub fn receipt(env: Env, actor: Address, id: BytesN<32>) -> Option<Receipt> {
        env.storage().persistent().get(&Key::Receipt(actor, id))
    }

    /// Pays `amount` of `token` from `member` to `to`, and the fee.
    pub fn pay(env: Env, member: Address, token: Address, to: Address, amount: i128, fee: Fee) {
        let cfg = read_config(&env);
        bump_instance(&env);
        party(&env, &cfg, &member, &[]);
        member.require_auth();
        let action = symbol_short!("pay");
        let request = env
            .crypto()
            .sha256(&(action.clone(), &member, &token, &to, amount, &fee).to_xdr(&env))
            .into();
        payment(&env, &cfg, action, request, member, token, to, amount, fee);
    }

    /// Deposits the member's own money into a vault. Returns the shares minted.
    pub fn deposit(env: Env, member: Address, deposit: Deposit, fee: Fee) -> i128 {
        let cfg = read_config(&env);
        bump_instance(&env);
        party(&env, &cfg, &member, &[&deposit.vault]);
        member.require_auth();
        let action = symbol_short!("deposit");
        let request = env
            .crypto()
            .sha256(&(action.clone(), &member, &deposit, &fee).to_xdr(&env))
            .into();
        check(&env, &cfg, &member, &fee);
        check_vault(&env, &cfg, &deposit);
        let shares = into_vault(&env, &member, &deposit);
        let effect = Effect {
            action,
            request,
            member: member.clone(),
            to: deposit.vault,
            asset: deposit.asset,
            amount: deposit.amount,
            shares,
        };
        settle(&env, &cfg, member, fee, effect);
        shares
    }

    /// An irrevocable gift of exactly `deposit.amount` from `payer` to `member`, deposited by the member
    /// in the same call. The shares are the member's; the payer keeps no right over them and pays the fee.
    pub fn fund_and_deposit(
        env: Env,
        payer: Address,
        member: Address,
        deposit: Deposit,
        fee: Fee,
    ) -> i128 {
        let cfg = read_config(&env);
        bump_instance(&env);
        party(&env, &cfg, &payer, &[&member, &deposit.vault]);
        party(&env, &cfg, &member, &[&deposit.vault]);
        payer.require_auth();
        member.require_auth();
        let action = symbol_short!("fund");
        let request = env
            .crypto()
            .sha256(&(action.clone(), &payer, &member, &deposit, &fee).to_xdr(&env))
            .into();
        check(&env, &cfg, &payer, &fee);
        check_vault(&env, &cfg, &deposit);
        send(&env, &cfg, &deposit.asset, &payer, &member, deposit.amount);
        let shares = into_vault(&env, &member, &deposit);
        let effect = Effect {
            action,
            request,
            member,
            to: deposit.vault,
            asset: deposit.asset,
            amount: deposit.amount,
            shares,
        };
        settle(&env, &cfg, payer, fee, effect);
        shares
    }

    /// The first payment of an account that may not exist yet: the factory creates it from its passkey,
    /// then it pays like any other. If somebody else created it first, the same signature still pays.
    pub fn create_and_pay(
        env: Env,
        key_data: Bytes,
        token: Address,
        to: Address,
        amount: i128,
        fee: Fee,
    ) -> Address {
        let cfg = read_config(&env);
        bump_instance(&env);
        let member = FactoryClient::new(&env, &cfg.factory).create(&key_data);
        party(&env, &cfg, &member, &[]);
        member.require_auth();
        let action = symbol_short!("create");
        let request = env
            .crypto()
            .sha256(&(action.clone(), &key_data, &token, &to, amount, &fee).to_xdr(&env))
            .into();
        payment(
            &env,
            &cfg,
            action,
            request,
            member.clone(),
            token,
            to,
            amount,
            fee,
        );
        member
    }
}
