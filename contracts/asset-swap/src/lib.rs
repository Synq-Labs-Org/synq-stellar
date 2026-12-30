#![no_std]
//! One atomic XLM/USDC swap for a member through one pinned pool, with the network fee in the same
//! transaction. Everything that decides where money may go is fixed at construction: the pool and the hash of
//! its code, the two tokens, the fee recipient and the highest fee in each token. A receipt per member and
//! request id refuses a second effect. No admin, no upgrade, no owner, no pause, no allowance, no custody,
//! and no function that can move this contract's own balance.
//!
//! The pool is not trusted: what it returns is ignored, the only transfer this contract permits it is exactly
//! the signed input, and the result is measured from this contract's own token balances. See README.md for
//! what the code hash does and does not prove.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, symbol_short,
    token::TokenClient,
    vec,
    xdr::ToXdr,
    Address, BytesN, Env, Executable, IntoVal, Map,
};
use sync_common::bump_instance;

/// The longest a signed swap may remain valid, in seconds.
pub const MAX_TERM_SECONDS: u64 = 300;

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// `(in_idx, out_idx)` is neither `(0, 1)` nor `(1, 0)`, or `fee_idx` is neither 0 nor 1.
    InvalidRoute = 1101,
    /// The ledger time is after `expiry`.
    Expired = 1102,
    /// `expiry` is more than [`MAX_TERM_SECONDS`] ahead.
    ExpiryTooFar = 1103,
    /// An input or minimum of zero or less, a maximum below the minimum, or a negative fee.
    BadAmount = 1104,
    FeeTooHigh = 1105,
    /// This member has already used this request id.
    Used = 1106,
    /// The member is this contract, the pool or the fee recipient.
    BadParty = 1107,
    /// The recipient is this contract, the pool or one of the tokens.
    BadRecipient = 1108,
    BelowMinOutput = 1109,
    AboveMaxOutput = 1110,
    /// The pool refused, failed, or answered with something that is not an amount.
    PoolCallFailed = 1111,
    /// The input was not fully used, or a balance of this contract did not reconcile.
    AccountingMismatch = 1112,
    /// The pool address does not run the pinned code.
    CodeMismatch = 1113,
    BadConfig = 1114,
    NotInitialized = 1115,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub pool: Address,
    pub token0: Address,
    pub token1: Address,
    pub pool_code: BytesN<32>,
    pub fee_to: Address,
    /// Exactly the two tokens, each with the highest fee collected in it.
    pub fee_caps: Map<Address, i128>,
}

/// What a request did. `request` is, as in the payment router, the SHA-256 of the XDR of the action's name
/// and all its arguments (the request id among them).
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub request: BytesN<32>,
    pub ledger: u32,
    pub amount_out: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Receipt(Address, BytesN<32>),
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn swap(
        env: Env,
        user: Address,
        in_idx: u32,
        out_idx: u32,
        in_amount: u128,
        out_min: u128,
    ) -> u128;
}

#[contractevent(topics = ["swap"])]
pub struct Swapped {
    #[topic]
    pub member: Address,
    /// The request id the member signed.
    #[topic]
    pub id: BytesN<32>,
    pub recipient: Address,
    pub token_in: Address,
    pub token_out: Address,
    pub in_idx: u32,
    pub out_idx: u32,
    pub exact_in: i128,
    pub min_out: i128,
    pub max_out: i128,
    pub expiry: u64,
    /// The measured output, all of it sent to `recipient`.
    pub amount_out: i128,
    pub fee_token: Address,
    pub fee: i128,
    pub fee_to: Address,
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

#[contract]
pub struct AssetSwap;

#[contractimpl]
impl AssetSwap {
    pub fn __constructor(
        env: Env,
        pool: Address,
        token0: Address,
        token1: Address,
        pool_code: BytesN<32>,
        fee_to: Address,
        fee_caps: Map<Address, i128>,
    ) {
        let me = env.current_contract_address();
        let asset = |a: &Address| a.executable() == Some(Executable::StellarAsset);
        if pool == me
            || token0 == token1
            || token0 == pool
            || token1 == pool
            || !asset(&token0)
            || !asset(&token1)
            || fee_to == me
            || fee_to == pool
            || fee_to == token0
            || fee_to == token1
            || fee_caps.len() != 2
            || !fee_caps.get(token0.clone()).is_some_and(|cap| cap > 0)
            || !fee_caps.get(token1.clone()).is_some_and(|cap| cap > 0)
        {
            fail(&env, Error::BadConfig);
        }
        if pool.executable() != Some(Executable::Wasm(pool_code.clone())) {
            fail(&env, Error::CodeMismatch);
        }
        env.storage().instance().set(
            &Key::Config,
            &Config {
                pool,
                token0,
                token1,
                pool_code,
                fee_to,
                fee_caps,
            },
        );
        bump_instance(&env);
    }

    pub fn config(env: Env) -> Config {
        read_config(&env)
    }

    /// What `member`'s request did, if it did anything.
    pub fn receipt(env: Env, member: Address, request: BytesN<32>) -> Option<Receipt> {
        env.storage()
            .persistent()
            .get(&Key::Receipt(member, request))
    }

    /// Takes exactly `exact_in` of token `in_idx` from `member`, swaps it in the pool and sends `recipient`
    /// all of the measured output of token `out_idx`, which must be within `[min_out, max_out]`. The member
    /// also pays `fee_amount` of token `fee_idx` to the fee recipient, from their own balance, on top of
    /// `exact_in`. Valid while the ledger time is at most `expiry`. Returns the output.
    #[allow(clippy::too_many_arguments)]
    pub fn swap(
        env: Env,
        member: Address,
        recipient: Address,
        request: BytesN<32>,
        in_idx: u32,
        out_idx: u32,
        exact_in: i128,
        min_out: i128,
        max_out: i128,
        expiry: u64,
        fee_idx: u32,
        fee_amount: i128,
    ) -> i128 {
        let cfg = read_config(&env);
        bump_instance(&env);
        let me = env.current_contract_address();
        if member == me || member == cfg.pool || member == cfg.fee_to {
            fail(&env, Error::BadParty);
        }
        // Covers every argument, and below it the two transfers out of the member's account.
        member.require_auth();
        if recipient == me
            || recipient == cfg.pool
            || recipient == cfg.token0
            || recipient == cfg.token1
        {
            fail(&env, Error::BadRecipient);
        }
        let (token_in, token_out) = match (in_idx, out_idx) {
            (0, 1) => (cfg.token0.clone(), cfg.token1.clone()),
            (1, 0) => (cfg.token1.clone(), cfg.token0.clone()),
            _ => fail(&env, Error::InvalidRoute),
        };
        let fee_token = match fee_idx {
            0 => cfg.token0.clone(),
            1 => cfg.token1.clone(),
            _ => fail(&env, Error::InvalidRoute),
        };
        if exact_in <= 0 || min_out <= 0 || max_out < min_out || fee_amount < 0 {
            fail(&env, Error::BadAmount);
        }
        // The constructor gave both tokens a cap.
        if cfg
            .fee_caps
            .get(fee_token.clone())
            .is_none_or(|cap| fee_amount > cap)
        {
            fail(&env, Error::FeeTooHigh);
        }
        let now = env.ledger().timestamp();
        if now > expiry {
            fail(&env, Error::Expired);
        }
        if expiry - now > MAX_TERM_SECONDS {
            fail(&env, Error::ExpiryTooFar);
        }
        // An archived receipt is restored by the network before the call runs, never read as absent.
        let key = Key::Receipt(member.clone(), request.clone());
        if env.storage().persistent().has(&key) {
            fail(&env, Error::Used);
        }
        let hash: BytesN<32> = env
            .crypto()
            .sha256(
                &(
                    symbol_short!("swap"),
                    &member,
                    &recipient,
                    &request,
                    in_idx,
                    out_idx,
                    exact_in,
                    min_out,
                    max_out,
                    expiry,
                    fee_idx,
                    fee_amount,
                )
                    .to_xdr(&env),
            )
            .into();

        let input = TokenClient::new(&env, &token_in);
        let output = TokenClient::new(&env, &token_out);
        // Tokens sent here earlier are part of the starting balances: neither spent nor paid out.
        let in_start = input.balance(&me);
        let out_start = output.balance(&me);
        input.transfer(&member, &me, &exact_in);
        if input.balance(&me).checked_sub(in_start) != Some(exact_in) {
            fail(&env, Error::AccountingMismatch);
        }
        // Both of the member's transfers happen before the pool runs, so nothing the member signed is left
        // for the pool to use, and the fee can never come out of what the pool delivers.
        if fee_amount > 0 {
            TokenClient::new(&env, &fee_token).transfer(&member, &cfg.fee_to, &fee_amount);
        }

        // The executable the next contract call runs, with an executable reference resolved.
        if cfg.pool.executable() != Some(Executable::Wasm(cfg.pool_code.clone())) {
            fail(&env, Error::CodeMismatch);
        }
        // All the pool may do in this contract's name: move exactly `exact_in` to itself, once.
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: token_in.clone(),
                    fn_name: symbol_short!("transfer"),
                    args: (&me, &cfg.pool, exact_in).into_val(&env),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        // Both amounts are positive i128, so the casts keep their value.
        let called = PoolClient::new(&env, &cfg.pool).try_swap(
            &me,
            &in_idx,
            &out_idx,
            &(exact_in as u128),
            &(min_out as u128),
        );
        if !matches!(called, Ok(Ok(_))) {
            fail(&env, Error::PoolCallFailed);
        }

        if input.balance(&me) != in_start {
            fail(&env, Error::AccountingMismatch);
        }
        let amount_out = output
            .balance(&me)
            .checked_sub(out_start)
            .unwrap_or_else(|| fail(&env, Error::AccountingMismatch));
        if amount_out < min_out {
            fail(&env, Error::BelowMinOutput);
        }
        if amount_out > max_out {
            fail(&env, Error::AboveMaxOutput);
        }
        output.transfer(&me, &recipient, &amount_out);
        if output.balance(&me) != out_start {
            fail(&env, Error::AccountingMismatch);
        }

        env.storage().persistent().set(
            &key,
            &Receipt {
                request: hash,
                ledger: env.ledger().sequence(),
                amount_out,
            },
        );
        Swapped {
            member,
            id: request,
            recipient,
            token_in,
            token_out,
            in_idx,
            out_idx,
            exact_in,
            min_out,
            max_out,
            expiry,
            amount_out,
            fee_token,
            fee: fee_amount,
            fee_to: cfg.fee_to,
        }
        .publish(&env);
        amount_out
    }
}
