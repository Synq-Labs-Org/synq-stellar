#![no_std]
//! Types and cross-contract clients of the asset vault, its mandate and its authority
//! (`docs/ASSET_VAULT.md`). This crate exports no contract functions.
//!
//! Lifetimes: no call here or in the three contracts extends an instance or code entry. Only each
//! contract's `keep_alive` does, which anyone may call. Persistent entries are extended when written.

use soroban_sdk::{
    contractclient, contracttype, Address, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
};
use sync_common::{Intent, Ticket, TTL_EXTEND_TO, TTL_THRESHOLD};

/// Asset index everywhere: pairs are in this order.
pub const USDC: u32 = 0;
pub const XLM: u32 = 1;

pub mod mode {
    pub const USDC_ONLY: u32 = 0;
    pub const XLM_ONLY: u32 = 1;
    pub const MIXED: u32 = 2;

    pub fn allows(mode: u32, asset: u32) -> bool {
        asset <= 1 && (mode == MIXED || mode == asset)
    }
}

pub mod action {
    pub const SUPPLY: u32 = 1;
    pub const WITHDRAW: u32 = 2;
    pub const EXPENSE: u32 = 512;
}

pub const BPS: i128 = 10_000;
pub const MAX_MEMBERS: u32 = 16;
pub const MAX_HOLDERS: u32 = 16;
pub const MAX_POOLS_PER_ASSET: u32 = 2;
/// How long `activate` waits for a holder who is in neither the proposed nor the active members.
pub const OUTSIDE_HOLDER_WAIT: u64 = 7 * 86_400;
pub const MIN_PERIOD_SECS: u64 = 86_400;

pub const MAX_REFLECTOR_AGE: u64 = 600;
pub const MAX_CHAINLINK_XLM_AGE: u64 = 14_400;
pub const MAX_CHAINLINK_USDC_AGE: u64 = 90_000;
pub const MAX_DIVERGENCE_BPS: u32 = 200;
pub const MIN_HAIRCUT_BPS: u32 = 200;
pub const MAX_HAIRCUT_BPS: u32 = 2_000;
pub const MAX_PRICED_PERIOD_BPS: u32 = 1_000;
pub const MAX_PRICED_LIFE_BPS: u32 = 2_000;

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetTerms {
    pub max_action: i128,
    pub max_period_spend: i128,
    pub agent_budget: i128,
    pub min_liquid_bps: u32,
    pub expense_max_op: i128,
    pub expense_max_period: i128,
}

/// One rule and one position: a pool and one of its assets.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolRule {
    pub pool: Address,
    pub wasm_hash: BytesN<32>,
    pub asset: u32,
    pub max_exposure_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cap {
    pub bps: u32,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PriceTerms {
    pub reflector_max_age: u64,
    pub xlm_max_age: u64,
    pub usdc_max_age: u64,
    pub max_divergence_bps: u32,
    pub haircut_bps: u32,
    /// USDC per XLM, scaled by 1e7.
    pub min_rate: i128,
    pub max_rate: i128,
    pub priced_deposit: bool,
    pub op: Cap,
    pub member: Cap,
    pub period: Cap,
    pub life_bps: u32,
    pub xlm_min_bps: u32,
    pub xlm_max_bps: u32,
}

/// The members' terms. Its XDR is what the mandate hashes.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Params {
    pub schema: u32,
    pub version: u32,
    pub group_id: BytesN<32>,
    pub network_id: BytesN<32>,
    pub vault: Address,
    pub authority: Address,
    pub mode: u32,
    pub usdc: Address,
    pub xlm: Address,
    pub members: Vec<Address>,
    /// Exactly two, by asset index.
    pub assets: Vec<AssetTerms>,
    /// Ascending by `(pool, asset)`.
    pub pools: Vec<PoolRule>,
    /// One for MIXED, none otherwise.
    pub price: Vec<PriceTerms>,
    /// None or one.
    pub expense_payee: Vec<Address>,
    pub period_secs: u64,
    pub agent: Address,
    pub agent_expires_at: u64,
    pub approval_deadline: u64,
    pub expires_at: u64,
    pub terms_hash: BytesN<32>,
}

impl Params {
    pub fn rule(&self, pool: &Address, asset: u32) -> Option<PoolRule> {
        self.pools
            .iter()
            .find(|r| &r.pool == pool && r.asset == asset)
    }

    /// The index of an asset address, if it is one of the two.
    pub fn asset_index(&self, asset: &Address) -> Option<u32> {
        if asset == &self.usdc {
            Some(USDC)
        } else if asset == &self.xlm {
            Some(XLM)
        } else {
            None
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Active {
    pub params: Params,
    pub hash: BytesN<32>,
    pub epoch: u32,
    pub paused: bool,
    pub agent_revoked: bool,
}

/// What the vault asks about one holder.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Consent {
    /// In the active members.
    pub member: bool,
    /// In the members of a proposal that can still be approved.
    pub pending: bool,
    /// Signed the active version.
    pub approved: bool,
    pub active_since: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proposal {
    pub params: Params,
    pub hash: BytesN<32>,
    pub proposer: Address,
    pub proposed_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OracleConfig {
    pub reflector: Address,
    pub reflector_hash: BytesN<32>,
    pub chainlink: Address,
    pub chainlink_hash: BytesN<32>,
    pub feed_xlm: BytesN<32>,
    pub feed_usdc: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultConfig {
    pub mode: u32,
    pub mandate: Address,
    pub authority: Address,
    pub usdc: Address,
    pub xlm: Address,
    pub min_first: Vec<i128>,
    pub allow_priced_deposit: bool,
    pub oracle: Vec<OracleConfig>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Lease {
    pub id: u64,
    pub holder: Address,
    pub asset: u32,
    pub mandate_hash: BytesN<32>,
    pub epoch: u32,
    pub actions: u32,
    pub pools: Vec<Address>,
    pub max_action: i128,
    pub budget: i128,
    pub spent: i128,
    pub expires_at: u64,
    pub revoked: bool,
}

#[contractclient(name = "MandateClient")]
pub trait MandateInterface {
    fn active(env: Env) -> Option<Active>;
    fn all_approved(env: Env, holders: Vec<Address>) -> bool;
    fn consent(env: Env, holder: Address) -> Consent;
}

#[contractclient(name = "AuthorityClient")]
pub trait AuthorityInterface {
    fn config(env: Env) -> (Address, Address);
    fn consume(env: Env, ticket: Ticket);
}

#[contractclient(name = "VaultClient")]
pub trait VaultInterface {
    fn config(env: Env) -> VaultConfig;
    fn shares(env: Env, member: Address) -> i128;
    fn holders(env: Env) -> Vec<Address>;
    fn intent(env: Env, id: BytesN<32>) -> Option<Intent>;
}

/// Writes a persistent entry and extends that entry only.
pub fn put<K: IntoVal<Env, Val>, V: IntoVal<Env, Val>>(env: &Env, key: &K, value: &V) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Reads a persistent entry. An archived one is restored by the transaction, never read as absent.
pub fn get<K: IntoVal<Env, Val>, V: TryFromVal<Env, Val>>(env: &Env, key: &K) -> Option<V> {
    env.storage().persistent().get::<K, V>(key)
}

/// For `keep_alive`: extends a persistent entry if it exists.
pub fn extend<K: IntoVal<Env, Val>>(env: &Env, key: &K) {
    if env.storage().persistent().has(key) {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

/// For `keep_alive`: extends the contract's instance and code.
pub fn extend_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
