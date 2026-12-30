#![no_std]
//! Shared ABI types, cross-contract client traits, checked math and TTL policy.
//! This crate exports no contract functions.

#[cfg(not(target_family = "wasm"))]
use soroban_sdk::xdr::ScVal;
use soroban_sdk::{
    contractclient, contracttype, xdr::r#const::ScSpecTypeDef, Address, BytesN, ConversionError,
    Env, IntoVal, SpecTypeDef, TryFromVal, Val, Vec, I256,
};

pub const BPS: i128 = 10_000;
pub const MAX_MEMBERS: u32 = 16;
pub const MAX_RULE_POOLS: u32 = 4;
/// Pools the vault can hold positions in at once (bounds NAV iteration across mandate revisions).
pub const MAX_VAULT_POOLS: u32 = 8;
pub const MAX_LEASE_DEPTH: u32 = 2;

/// Ledgers per day at a 5 second close time.
pub const DAY_LEDGERS: u32 = 17_280;
pub const TTL_THRESHOLD: u32 = 30 * DAY_LEDGERS;
pub const TTL_EXTEND_TO: u32 = 120 * DAY_LEDGERS;

pub mod action {
    pub const SUPPLY: u32 = 1;
    pub const WITHDRAW: u32 = 2;
    pub const SUPPLY_COLLATERAL: u32 = 4;
    pub const WITHDRAW_COLLATERAL: u32 = 8;
    pub const BORROW: u32 = 16;
    pub const REPAY: u32 = 32;
    /// Convert base asset into a venue's receipt token.
    pub const ENTER: u32 = 64;
    /// Convert a venue's receipt token back into base asset.
    pub const EXIT: u32 = 128;
    pub const NON_DEBT: u32 =
        SUPPLY | WITHDRAW | SUPPLY_COLLATERAL | WITHDRAW_COLLATERAL | ENTER | EXIT;
    pub const DEBT: u32 = BORROW | REPAY;

    /// True when `a` is exactly one known action bit.
    pub fn is_single(a: u32) -> bool {
        a.count_ones() == 1 && a & !(NON_DEBT | DEBT) == 0
    }

    /// Actions that add risk and therefore consume lease budget and the mandate period cap.
    pub fn consumes_budget(a: u32) -> bool {
        a == SUPPLY || a == SUPPLY_COLLATERAL || a == BORROW || a == ENTER
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolRule {
    pub pool: Address,
    pub wasm_hash: BytesN<32>,
    pub max_exposure_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DebtRule {
    pub asset: Address,
    pub max_debt: i128,
    pub min_health_bps: u32,
}

/// The ABI field `debt: Option<DebtRule>`. soroban-sdk 30.1.0 cannot derive `contracttype` for a struct
/// holding an `Option` of a user type when `testutils` is on, so this wrapper supplies the conversions.
/// Its wire encoding (void or the DebtRule map) and contract spec type are exactly those of
/// `Option<DebtRule>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Debt(pub Option<DebtRule>);

impl SpecTypeDef for Debt {
    const SPEC_TYPE_DEF: ScSpecTypeDef = <Option<DebtRule> as SpecTypeDef>::SPEC_TYPE_DEF;
}

impl TryFromVal<Env, Val> for Debt {
    type Error = ConversionError;
    fn try_from_val(env: &Env, val: &Val) -> Result<Self, ConversionError> {
        if val.is_void() {
            Ok(Debt(None))
        } else {
            DebtRule::try_from_val(env, val)
                .map(|d| Debt(Some(d)))
                .map_err(|_| ConversionError)
        }
    }
}

impl TryFromVal<Env, Debt> for Val {
    type Error = ConversionError;
    fn try_from_val(env: &Env, v: &Debt) -> Result<Self, ConversionError> {
        match &v.0 {
            Some(d) => Val::try_from_val(env, d).map_err(|_| ConversionError),
            None => Ok(Val::VOID.into()),
        }
    }
}

impl TryFromVal<Env, &Debt> for Val {
    type Error = ConversionError;
    fn try_from_val(env: &Env, v: &&Debt) -> Result<Self, ConversionError> {
        <Val as TryFromVal<Env, Debt>>::try_from_val(env, *v)
    }
}

#[cfg(all(feature = "testutils", not(target_family = "wasm")))]
mod debt_testutils {
    use super::{Debt, DebtRule};
    use soroban_sdk::testutils::arbitrary::SorobanArbitrary;
    use soroban_sdk::{ConversionError, Env, TryFromVal};

    impl SorobanArbitrary for Debt {
        type Prototype = Option<<DebtRule as SorobanArbitrary>::Prototype>;
    }

    impl TryFromVal<Env, Option<<DebtRule as SorobanArbitrary>::Prototype>> for Debt {
        type Error = ConversionError;
        fn try_from_val(
            env: &Env,
            v: &Option<<DebtRule as SorobanArbitrary>::Prototype>,
        ) -> Result<Self, ConversionError> {
            match v {
                Some(p) => DebtRule::try_from_val(env, p)
                    .map(|d| Debt(Some(d)))
                    .map_err(|_| ConversionError),
                None => Ok(Debt(None)),
            }
        }
    }
}

#[cfg(not(target_family = "wasm"))]
impl TryFrom<&Debt> for ScVal {
    type Error = soroban_sdk::xdr::Error;
    fn try_from(v: &Debt) -> Result<Self, soroban_sdk::xdr::Error> {
        match &v.0 {
            Some(d) => ScVal::try_from(d),
            None => Ok(ScVal::Void),
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MandateParams {
    pub version: u32,
    pub group_id: BytesN<32>,
    pub network_id: BytesN<32>,
    pub vault: Address,
    pub authority: Address,
    pub asset: Address,
    pub members: Vec<Address>,
    pub pools: Vec<PoolRule>,
    pub debt: Debt,
    pub min_liquid_bps: u32,
    pub max_action: i128,
    pub max_period_spend: i128,
    pub period_secs: u64,
    pub agent_budget: i128,
    pub agent: Address,
    pub agent_expires_at: u64,
    pub oracle_max_age: u64,
    pub oracle_max_dev_bps: u32,
    pub approval_deadline: u64,
    pub expires_at: u64,
    pub terms_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveMandate {
    pub params: MandateParams,
    pub hash: BytesN<32>,
    pub epoch: u32,
    pub paused: bool,
    pub agent_revoked: bool,
}

impl ActiveMandate {
    /// Unpaused and unexpired.
    pub fn is_open(&self, env: &Env) -> bool {
        !self.paused && env.ledger().timestamp() < self.params.expires_at
    }

    pub fn rule(&self, pool: &Address) -> Option<PoolRule> {
        self.params.pools.iter().find(|r| &r.pool == pool)
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proposal {
    pub params: MandateParams,
    pub hash: BytesN<32>,
    pub proposer: Address,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Lease {
    pub id: u64,
    pub parent: Option<u64>,
    pub depth: u32,
    pub holder: Address,
    pub mandate_hash: BytesN<32>,
    pub epoch: u32,
    pub actions: u32,
    pub pools: Vec<Address>,
    pub max_action: i128,
    pub budget: i128,
    pub reserved: i128,
    pub spent: i128,
    pub expires_at: u64,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ticket {
    pub agent: Address,
    pub lease: u64,
    pub action: u32,
    pub pool: Address,
    pub asset: Address,
    pub amount: i128,
    pub min_effect: i128,
    pub nonce: BytesN<32>,
    pub deadline: u64,
    pub mandate_hash: BytesN<32>,
    pub epoch: u32,
    pub snapshot_hash: BytesN<32>,
    pub plan_hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NavQuote {
    pub ledger: u32,
    pub total_shares: i128,
    pub liabilities: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Intent {
    pub id: BytesN<32>,
    pub member: Address,
    pub receiver: Address,
    pub max_amount: i128,
    pub min_shares: i128,
    pub mandate_hash: BytesN<32>,
    pub expires_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Valuation {
    pub idle: i128,
    pub positions: i128,
    pub debt: i128,
    pub nav: i128,
    pub total_shares: i128,
    pub reserved_exits: i128,
    pub ledger: u32,
}

#[contractclient(name = "MandateClient")]
pub trait MandateInterface {
    fn active(env: Env) -> Option<ActiveMandate>;
}

#[contractclient(name = "AuthorityClient")]
pub trait AuthorityInterface {
    fn consume(env: Env, ticket: Ticket);
}

/// A venue converts the vault's base asset into one receipt token and back. The interface is frozen in
/// `docs/architecture/VENUES.md`. The vault is the only caller of `enter` and `exit` and always holds
/// the receipt.
#[contractclient(name = "VenueClient")]
pub trait Venue {
    fn vault(env: Env) -> Address;
    fn base(env: Env) -> Address;
    fn receipt(env: Env) -> Address;
    /// Returns the receipt atoms delivered to the vault.
    fn enter(env: Env, amount: i128) -> i128;
    /// Returns the base atoms delivered to the vault.
    fn exit(env: Env, receipt_amount: i128) -> i128;
    /// Conservative base value of `receipt_amount`, rounded down.
    fn value(env: Env, receipt_amount: i128) -> i128;
    /// Receipt atoms that can be exited now, at most `receipt_amount`.
    fn max_exit(env: Env, receipt_amount: i128) -> i128;
}

#[contractclient(name = "VaultClient")]
pub trait VaultInterface {
    fn shares(env: Env, member: Address) -> i128;
    fn intent(env: Env, id: BytesN<32>) -> Option<Intent>;
    fn intent_live(env: Env, id: BytesN<32>) -> bool;
    fn deposit_from(env: Env, receiver: Address, intent_id: BytesN<32>, amount: i128) -> i128;
}

/// floor(a * b / d) with a 256-bit intermediate. `None` on negative input, zero divisor or overflow.
pub fn mul_div_floor(env: &Env, a: i128, b: i128, d: i128) -> Option<i128> {
    if a < 0 || b < 0 || d <= 0 {
        return None;
    }
    I256::from_i128(env, a)
        .mul(&I256::from_i128(env, b))
        .div(&I256::from_i128(env, d))
        .to_i128()
}

/// ceil(a * b / d), same domain as [`mul_div_floor`].
pub fn mul_div_ceil(env: &Env, a: i128, b: i128, d: i128) -> Option<i128> {
    if a < 0 || b < 0 || d <= 0 {
        return None;
    }
    let div = I256::from_i128(env, d);
    I256::from_i128(env, a)
        .mul(&I256::from_i128(env, b))
        .add(&I256::from_i128(env, d - 1))
        .div(&div)
        .to_i128()
}

/// Extends the instance (and code) TTL.
pub fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Writes a persistent entry and extends its TTL.
pub fn put<K: IntoVal<Env, Val>, V: IntoVal<Env, Val>>(env: &Env, key: &K, value: &V) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// Reads a persistent entry, extending its TTL when present. An archived entry is never observed as
/// absent: the transaction restores it automatically and reads the old value, or fails.
pub fn get<K: IntoVal<Env, Val>, V: soroban_sdk::TryFromVal<Env, Val>>(
    env: &Env,
    key: &K,
) -> Option<V> {
    let v = env.storage().persistent().get::<K, V>(key);
    if v.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    v
}
