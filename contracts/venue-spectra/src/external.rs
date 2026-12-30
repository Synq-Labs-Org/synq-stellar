//! Minimal interface declarations of the external Spectra contracts, written by hand from their public ABI
//! (perspectivefi/spectra-core-stellar-public @ fae56aa0). No upstream source or WASM is included here.

use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env, Vec};

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderType {
    /// Maker sells the wrapper share, the taker pays PT (the venue's exit side).
    IbtForPt,
    /// Maker sells PT, the taker pays the wrapper share (the venue's enter side).
    PtForIbt,
    IbtForYt,
    YtForIbt,
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MakerTokenType {
    Ibt,
    VaultShare,
    Underlying,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Order {
    pub salt: u64,
    pub expiry: u64,
    pub order_type: OrderType,
    pub pt: Address,
    pub maker: Address,
    pub receiver: Address,
    pub making_amount: i128,
    pub implied_rate: i128,
    pub maker_token_type: MakerTokenType,
    pub fail_safe_rate: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OrderStatus {
    pub remaining: i128,
    pub filled_amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FillOrderParams {
    pub order: Order,
    pub making_amount: i128,
    pub max_taking: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OrderResult {
    pub actual_taking: i128,
    pub actual_making: i128,
}

#[contractclient(name = "EngineClient")]
pub trait Engine {
    fn get_registry(env: Env) -> Address;
    fn get_fee_rate(env: Env) -> i128;
    fn hash_order(env: Env, order: Order) -> BytesN<32>;
    fn order_status_raw(env: Env, order_id: BytesN<32>) -> Option<OrderStatus>;
    fn fill_orders(
        env: Env,
        caller: Address,
        receiver: Address,
        params: Vec<FillOrderParams>,
        taker_input_token: Address,
        taker_input_amount: i128,
    ) -> Vec<OrderResult>;
}

#[contractclient(name = "PtClient")]
pub trait PrincipalToken {
    fn underlying(env: Env) -> Address;
    fn get_ibt(env: Env) -> Address;
    fn get_yt(env: Env) -> Address;
    fn maturity(env: Env) -> u64;
    fn pricing_data(env: Env) -> (i128, i128, u64);
    fn preview_redeem(env: Env, shares: i128) -> i128;
    fn preview_redeem_for_ibt(env: Env, shares: i128) -> i128;
    fn redeem(env: Env, caller: Address, shares: i128, receiver: Address, owner: Address) -> i128;
}

#[contractclient(name = "WrapperClient")]
pub trait Wrapper {
    fn preview_deposit(env: Env, assets: i128) -> i128;
    fn preview_redeem(env: Env, shares: i128) -> i128;
    fn max_redeem(env: Env, owner: Address) -> i128;
    fn deposit(env: Env, assets: i128, receiver: Address, from: Address, operator: Address)
        -> i128;
    fn redeem(env: Env, shares: i128, receiver: Address, owner: Address, operator: Address)
        -> i128;
}

#[contractclient(name = "RegistryClient")]
pub trait Registry {
    fn is_registered_pt(env: Env, pt: Address) -> bool;
}
