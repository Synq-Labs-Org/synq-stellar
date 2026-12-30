//! DeFindex venue (docs/architecture/VENUES.md): base asset in, external DeFindex vault shares out.
//!
//! Pinned upstream: github.com/defindex-io/stellar-contracts at 7addd6f659b1cb53fcac2f605a51a00007f65645
//! (GPL-3.0, per the workspace `license` field). This crate copies no upstream code: it declares the parts
//! of the public ABI it calls.
//!
//! One DeFindex vault with one asset and one Blend strategy, fixed at construction. The venue has no
//! admin and calls no manager, rebalance, rescue, fee or upgrade function of the external vault.
//!
//! Valuation comes from `get_asset_amounts_per_shares`, the same computation `withdraw` uses: idle plus
//! strategy balance, net of fees locked on every gain up to this ledger. Fees are therefore deducted
//! once, by DeFindex. Unharvested BLND emissions are not part of it. That call also updates the external
//! vault's fee report, so `value` is not storage read-only.
//!
//! `value` is accounting value. What can leave now is reported by `max_exit`, which bounds it by the
//! external vault's idle cash plus what the Blend pool can pay out.
#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error,
    token::TokenClient,
    vec, Address, BytesN, Env, Executable, IntoVal, Map, String, Symbol, Val, Vec,
};
use sync_common::{bump_instance, mul_div_ceil, mul_div_floor};

const SCALAR_7: i128 = 10_000_000;
const SCALAR_12: i128 = 1_000_000_000_000;
/// Atoms of pool liquidity left unused by `max_exit`, to absorb strategy share rounding.
const LIQUIDITY_MARGIN: i128 = 100;

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// The external vault is not exactly one base asset with the one expected strategy.
    BadExternalVault = 1,
    CodeMismatch = 2,
    BadAmount = 3,
    StrategyPaused = 4,
    Overflow = 5,
    NothingReceived = 6,
    BalanceMismatch = 7,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub vault: Address,
    pub base: Address,
    /// The DeFindex vault, which is also its own share token.
    pub receipt: Address,
    pub strategy: Address,
    /// The Blend pool the strategy supplies. The strategy exposes no getter for it, so the deployer must
    /// check the strategy's instance storage before using this venue.
    pub pool: Address,
    pub receipt_wasm: BytesN<32>,
    pub strategy_wasm: BytesN<32>,
    pub pool_wasm: BytesN<32>,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
}

// Upstream `common/src/models.rs`.
#[contracttype]
#[derive(Clone, Debug)]
pub struct Strategy {
    pub address: Address,
    pub name: String,
    pub paused: bool,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct AssetStrategySet {
    pub address: Address,
    pub strategies: Vec<Strategy>,
}

// Blend V2 `pool` reserve, as confirmed in docs/preflight/blend.md.
#[contracttype]
#[derive(Clone, Debug)]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Reserve {
    pub asset: Address,
    pub config: Map<Symbol, Val>,
    pub data: ReserveData,
    pub scalar: i128,
}

#[contractclient(name = "DeFindexClient")]
pub trait DeFindexVault {
    fn get_assets(env: Env) -> Vec<AssetStrategySet>;
    fn get_asset_amounts_per_shares(env: Env, vault_shares: i128) -> Vec<i128>;
    fn deposit(
        env: Env,
        amounts_desired: Vec<i128>,
        amounts_min: Vec<i128>,
        from: Address,
        invest: bool,
    ) -> Val;
    fn withdraw(
        env: Env,
        withdraw_shares: i128,
        min_amounts_out: Vec<i128>,
        from: Address,
    ) -> Vec<i128>;
}

#[contractclient(name = "StrategyClient")]
pub trait StrategyContract {
    fn asset(env: Env) -> Address;
}

#[contractclient(name = "PoolClient")]
pub trait BlendPool {
    fn get_reserve(env: Env, asset: Address) -> Reserve;
}

#[contract]
pub struct DeFindexVenue;

fn config(env: &Env) -> Config {
    bump_instance(env);
    env.storage().instance().get(&Key::Config).unwrap()
}

fn require_code(env: &Env, contract: &Address, hash: &BytesN<32>) {
    if contract.executable() != Some(Executable::Wasm(hash.clone())) {
        panic_with_error!(env, Error::CodeMismatch);
    }
}

/// The external vault's single asset entry, if it still is exactly (base, [strategy]).
fn strategy_entry(env: &Env, cfg: &Config) -> Strategy {
    let assets = DeFindexClient::new(env, &cfg.receipt).get_assets();
    match assets.get(0) {
        Some(a) if assets.len() == 1 && a.address == cfg.base && a.strategies.len() == 1 => {
            let s = a.strategies.get_unchecked(0);
            if s.address != cfg.strategy {
                panic_with_error!(env, Error::BadExternalVault);
            }
            s
        }
        _ => panic_with_error!(env, Error::BadExternalVault),
    }
}

fn accounting_value(env: &Env, cfg: &Config, shares: i128) -> i128 {
    if shares < 0 {
        panic_with_error!(env, Error::BadAmount);
    }
    if shares == 0 {
        return 0;
    }
    // Panics, rather than guessing, if the external vault or the pool cannot price.
    DeFindexClient::new(env, &cfg.receipt)
        .get_asset_amounts_per_shares(&shares)
        .get_unchecked(0)
}

/// Underlying the pool can pay out now: its cash, and no more than keeps utilisation below 100%.
fn pool_free(env: &Env, cfg: &Config) -> i128 {
    let d = PoolClient::new(env, &cfg.pool).get_reserve(&cfg.base).data;
    let free = || -> Option<i128> {
        let owed = mul_div_ceil(env, d.d_supply, d.d_rate, SCALAR_12)?;
        let supplied = mul_div_ceil(env, owed, SCALAR_7, SCALAR_7 - 1)?;
        let kept_b = mul_div_ceil(env, supplied, SCALAR_12, d.b_rate)?;
        mul_div_floor(env, (d.b_supply - kept_b).max(0), d.b_rate, SCALAR_12)
    };
    let free = free().unwrap_or_else(|| panic_with_error!(env, Error::Overflow));
    free.min(TokenClient::new(env, &cfg.base).balance(&cfg.pool))
}

/// Authorizes the one nested transfer the external vault makes from this contract.
fn authorize_transfer(env: &Env, token: &Address, to: &Address, amount: i128) {
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (env.current_contract_address(), to.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}

#[contractimpl]
impl DeFindexVenue {
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        vault: Address,
        base: Address,
        receipt: Address,
        strategy: Address,
        pool: Address,
        receipt_wasm: BytesN<32>,
        strategy_wasm: BytesN<32>,
        pool_wasm: BytesN<32>,
    ) {
        let cfg = Config {
            vault,
            base,
            receipt,
            strategy,
            pool,
            receipt_wasm,
            strategy_wasm,
            pool_wasm,
        };
        if cfg.base == cfg.receipt {
            panic_with_error!(&env, Error::BadExternalVault);
        }
        require_code(&env, &cfg.receipt, &cfg.receipt_wasm);
        require_code(&env, &cfg.strategy, &cfg.strategy_wasm);
        require_code(&env, &cfg.pool, &cfg.pool_wasm);
        strategy_entry(&env, &cfg);
        if StrategyClient::new(&env, &cfg.strategy).asset() != cfg.base {
            panic_with_error!(&env, Error::BadExternalVault);
        }
        env.storage().instance().set(&Key::Config, &cfg);
        bump_instance(&env);
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    pub fn vault(env: Env) -> Address {
        config(&env).vault
    }

    pub fn base(env: Env) -> Address {
        config(&env).base
    }

    pub fn receipt(env: Env) -> Address {
        config(&env).receipt
    }

    /// Deposits `amount` base from the vault and sends it the external shares minted.
    pub fn enter(env: Env, amount: i128) -> i128 {
        let cfg = config(&env);
        cfg.vault.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        require_code(&env, &cfg.receipt, &cfg.receipt_wasm);
        require_code(&env, &cfg.strategy, &cfg.strategy_wasm);
        require_code(&env, &cfg.pool, &cfg.pool_wasm);
        // A paused strategy would leave the deposit idle in the external vault.
        if strategy_entry(&env, &cfg).paused {
            panic_with_error!(&env, Error::StrategyPaused);
        }

        let me = env.current_contract_address();
        let base = TokenClient::new(&env, &cfg.base);
        let shares = TokenClient::new(&env, &cfg.receipt);
        let base_before = base.balance(&me);
        let shares_before = shares.balance(&me);

        base.transfer(&cfg.vault, &me, &amount);
        authorize_transfer(&env, &cfg.base, &cfg.receipt, amount);
        DeFindexClient::new(&env, &cfg.receipt).deposit(
            &vec![&env, amount],
            &vec![&env, amount],
            &me,
            &true,
        );

        let minted = shares.balance(&me) - shares_before;
        if minted <= 0 {
            panic_with_error!(&env, Error::NothingReceived);
        }
        shares.transfer(&me, &cfg.vault, &minted);
        let unused = base.balance(&me) - base_before;
        if unused < 0 {
            panic_with_error!(&env, Error::BalanceMismatch);
        }
        if unused > 0 {
            base.transfer(&me, &cfg.vault, &unused);
        }
        minted
    }

    /// Redeems `receipt_amount` external shares from the vault and sends it the base received. Does not
    /// check code hashes, so that a changed dependency cannot trap members.
    pub fn exit(env: Env, receipt_amount: i128) -> i128 {
        let cfg = config(&env);
        cfg.vault.require_auth();
        if receipt_amount <= 0 {
            panic_with_error!(&env, Error::BadAmount);
        }
        let me = env.current_contract_address();
        let base = TokenClient::new(&env, &cfg.base);
        let shares = TokenClient::new(&env, &cfg.receipt);
        let base_before = base.balance(&me);
        let shares_before = shares.balance(&me);

        shares.transfer(&cfg.vault, &me, &receipt_amount);
        // The minimum out is enforced by the vault (`min_effect` and its deviation bound).
        DeFindexClient::new(&env, &cfg.receipt).withdraw(&receipt_amount, &vec![&env, 0i128], &me);

        if shares.balance(&me) != shares_before {
            panic_with_error!(&env, Error::BalanceMismatch);
        }
        let received = base.balance(&me) - base_before;
        if received <= 0 {
            panic_with_error!(&env, Error::NothingReceived);
        }
        base.transfer(&me, &cfg.vault, &received);
        received
    }

    /// Base atoms `receipt_amount` shares are worth, net of fees, rounded down.
    pub fn value(env: Env, receipt_amount: i128) -> i128 {
        accounting_value(&env, &config(&env), receipt_amount)
    }

    /// Shares that can be exited now, bounded by the liquidity behind them.
    pub fn max_exit(env: Env, receipt_amount: i128) -> i128 {
        let cfg = config(&env);
        let value = accounting_value(&env, &cfg, receipt_amount);
        if value == 0 {
            return 0;
        }
        let idle = TokenClient::new(&env, &cfg.base).balance(&cfg.receipt);
        let liquid = idle
            .checked_add((pool_free(&env, &cfg) - LIQUIDITY_MARGIN).max(0))
            .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow));
        if value <= liquid {
            receipt_amount
        } else {
            mul_div_floor(&env, receipt_amount, liquid, value)
                .unwrap_or_else(|| panic_with_error!(&env, Error::Overflow))
        }
    }
}
