//! Sync venue for Spectra principal tokens (docs/architecture/VENUES.md). The receipt is the PT. The vault
//! never receives a yield token: the venue only ever sends the base asset, the PT and wrapper-share dust.
//!
//! Before maturity PT can only be bought or sold against registered limit orders. Because `enter` and `exit`
//! take an amount only, makers (or anyone on their behalf) first list an already registered order with
//! [`SpectraVenue::post_order`]. Listing is permissionless, moves no funds and grants nothing: the order's
//! terms were authorised by its maker when it was registered in the engine.
//!
//! No order ever prices the position. `value` is the amount redeemable for the PT discounted at
//! `max_implied_rate`, the worst rate at which this venue will trade.
#![no_std]

pub mod external;
pub mod price;

use external::{
    EngineClient, FillOrderParams, MakerTokenType, Order, OrderType, PtClient, RegistryClient,
    WrapperClient,
};
use price::{factor, slack, ONE};
use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    vec, Address, BytesN, Env, Executable, IntoVal, Symbol, Vec,
};
use sync_common::{bump_instance, mul_div_ceil, mul_div_floor};

const MAX_TERM: u64 = 5 * 31_536_000;

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    BadConfig = 1,
    UnapprovedMarket = 2,
    CodeMismatch = 3,
    BadAmount = 4,
    Matured = 5,
    BadOrder = 6,
    OrderNotFillable = 7,
    BookFull = 8,
    NoLiquidity = 9,
    BadEffect = 10,
    Math = 11,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub vault: Address,
    pub base: Address,
    /// The principal token.
    pub receipt: Address,
    pub registry: Address,
    pub engine: Address,
    /// The PT's interest-bearing token, a wrapper over the base asset.
    pub wrapper: Address,
    pub receipt_hash: BytesN<32>,
    pub engine_hash: BytesN<32>,
    pub wrapper_hash: BytesN<32>,
    pub maturity: u64,
    /// 1e18 = 100% a year. Discount rate of `value` and the ceiling for listed orders.
    pub max_implied_rate: i128,
    /// Smallest funded size (in the maker's token) that may occupy a listing.
    pub min_order: i128,
}

/// Constructor arguments beyond the three every venue takes.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Setup {
    pub registry: Address,
    pub engine: Address,
    pub wrapper: Address,
    pub receipt_hash: BytesN<32>,
    pub engine_hash: BytesN<32>,
    pub wrapper_hash: BytesN<32>,
    pub maturity: u64,
    pub max_implied_rate: i128,
    pub min_order: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    /// The two listing places of a side; `true` is the side where makers sell PT (used by `enter`),
    /// `false` the side where they buy it (used by `exit`).
    BestPrice(bool),
    LargestFunded(bool),
}

#[contractevent]
pub struct Posted {
    #[topic]
    pub maker: Address,
    pub order_id: BytesN<32>,
}

#[contractevent]
pub struct Entered {
    pub base_spent: i128,
    pub receipt_out: i128,
}

#[contractevent]
pub struct Exited {
    pub receipt_in: i128,
    pub base_out: i128,
}

fn fail(env: &Env, e: Error) -> ! {
    panic_with_error!(env, e)
}

fn config(env: &Env) -> Config {
    bump_instance(env);
    env.storage()
        .instance()
        .get(&Key::Config)
        .unwrap_or_else(|| fail(env, Error::BadConfig))
}

/// For the venue a higher rate is a better buy and a lower rate is a better sale.
fn better(buy: bool, a: &Order, b: &Order) -> bool {
    if buy {
        a.implied_rate > b.implied_rate
    } else {
        a.implied_rate < b.implied_rate
    }
}

fn listed(env: &Env, key: &Key) -> Option<Order> {
    env.storage().instance().get(key)
}

/// The listed orders of one side, best price first. Entries may be dead.
fn book(env: &Env, buy: bool) -> Vec<Order> {
    let mut side = Vec::new(env);
    for order in [Key::BestPrice(buy), Key::LargestFunded(buy)]
        .iter()
        .filter_map(|key| listed(env, key))
    {
        match side.first() {
            Some(first) if better(buy, &order, &first) => side.push_front(order),
            _ => side.push_back(order),
        }
    }
    side
}

fn math(env: &Env, v: Option<i128>) -> i128 {
    v.unwrap_or_else(|| fail(env, Error::Math))
}

fn balance(env: &Env, asset: &Address, who: &Address) -> i128 {
    token::Client::new(env, asset).balance(who)
}

fn check_code(env: &Env, contract: &Address, hash: &BytesN<32>) {
    if contract.executable() != Some(Executable::Wasm(hash.clone())) {
        fail(env, Error::CodeMismatch);
    }
}

/// Authorises exactly one `asset.transfer(venue, to, amount)` made one frame below the next call.
fn allow_pull(env: &Env, asset: &Address, to: &Address, amount: i128) {
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: asset.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (env.current_contract_address(), to.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}

/// How much of a listed order can be filled now, in the maker's token. Zero when it is dead or unfunded.
fn fillable(env: &Env, c: &Config, order: &Order) -> i128 {
    if order.expiry <= env.ledger().timestamp() {
        return 0;
    }
    let engine = EngineClient::new(env, &c.engine);
    let Some(status) = engine.order_status_raw(&engine.hash_order(order)) else {
        return 0;
    };
    // The engine stores remaining + 1; 1 means filled or cancelled.
    let remaining = status.remaining - 1;
    let asset = match order.order_type {
        OrderType::PtForIbt => &c.receipt,
        _ => &c.wrapper,
    };
    let t = token::Client::new(env, asset);
    let amount = remaining
        .min(t.balance(&order.maker))
        .min(t.allowance(&order.maker, &c.engine));
    if amount < c.min_order {
        0
    } else {
        amount
    }
}

/// Inputs for pricing an order, read once per call.
struct Market {
    /// Base per wrapper share unit, 1e18.
    ibt_rate: i128,
    /// Base per PT unit at maturity, 1e18.
    face: i128,
    secs: u64,
    fee: i128,
}

impl Market {
    fn read(env: &Env, c: &Config) -> Market {
        let (ibt_rate_ray, face, maturity) = PtClient::new(env, &c.receipt).pricing_data();
        Market {
            ibt_rate: ibt_rate_ray / 1_000_000_000,
            face,
            secs: maturity - env.ledger().timestamp(),
            fee: EngineClient::new(env, &c.engine).get_fee_rate(),
        }
    }

    /// Wrapper shares per PT (1e18) at `rate`.
    fn price(&self, env: &Env, rate: i128) -> i128 {
        let f = math(env, factor(env, rate, self.secs));
        let in_base = math(env, mul_div_floor(env, self.face, ONE, f));
        math(env, mul_div_floor(env, in_base, ONE, self.ibt_rate))
    }

    /// Upper bound of what one PT costs the venue, engine fee included.
    fn buy_price(&self, env: &Env, order: &Order) -> i128 {
        let rate = math(
            env,
            mul_div_floor(env, order.implied_rate, ONE - self.fee, ONE),
        );
        let p = self.price(env, rate);
        p + slack(p)
    }

    /// Lower bound of what the venue receives for one PT, engine fee included.
    fn sell_price(&self, env: &Env, order: &Order) -> i128 {
        let rate = math(
            env,
            mul_div_floor(env, order.implied_rate, ONE + self.fee, ONE),
        );
        let p = self.price(env, rate);
        p - slack(p)
    }
}

/// What to take from `order` with at most `left` of the taker's token (wrapper shares when the venue buys
/// PT, PT when it sells). `None` when the order is dead or nothing would fit.
fn plan(
    env: &Env,
    c: &Config,
    m: &Market,
    order: Order,
    left: i128,
    buy: bool,
) -> Option<FillOrderParams> {
    let margin = if buy { 2 } else { 4 };
    let capacity = fillable(env, c, &order);
    if capacity == 0 || left <= margin {
        return None;
    }
    let (p, take) = if buy {
        let p = m.buy_price(env, &order);
        (p, math(env, mul_div_floor(env, left - margin, ONE, p)))
    } else {
        let p = m.sell_price(env, &order);
        (p, math(env, mul_div_floor(env, left - margin, p, ONE)))
    };
    let take = capacity.min(take);
    if take <= 0 {
        return None;
    }
    let cost = if buy {
        mul_div_ceil(env, take, p, ONE)
    } else {
        mul_div_ceil(env, take, ONE, p)
    };
    Some(FillOrderParams {
        order,
        making_amount: take,
        max_taking: (math(env, cost) + margin).min(left),
    })
}

/// How much of `budget` the listed orders of one side can absorb, if each of them fills.
fn planned(env: &Env, c: &Config, m: &Market, budget: i128, buy: bool) -> i128 {
    let mut left = budget;
    for order in book(env, buy).iter() {
        if let Some(p) = plan(env, c, m, order, left, buy) {
            left -= p.max_taking;
        }
    }
    budget - left
}

/// Fills the listed orders one at a time with up to `budget` of `input`, so that one which cannot be
/// filled is passed over and its share of the budget goes to the next. The engine returns what it does
/// not use.
fn fill(env: &Env, c: &Config, m: &Market, input: &Address, budget: i128, buy: bool) {
    let me = env.current_contract_address();
    let engine = EngineClient::new(env, &c.engine);
    let start = balance(env, input, &me);
    let mut left = budget;
    for order in book(env, buy).iter() {
        if let Some(p) = plan(env, c, m, order, left, buy) {
            let pay = p.max_taking;
            allow_pull(env, input, &c.engine, pay);
            // A refusal reverts that one call only.
            let _ = engine.try_fill_orders(&me, &me, &vec![env, p], input, &pay);
            left = budget - (start - balance(env, input, &me));
        }
    }
}

/// Puts `order` in the book of its side; see `post_order` and `replace_order`.
fn list(env: &Env, order: Order, replace: bool) {
    let c = config(env);
    let buy = match order.order_type {
        OrderType::PtForIbt => true,
        OrderType::IbtForPt => false,
        _ => fail(env, Error::BadOrder),
    };
    if order.pt != c.receipt
        || order.maker_token_type != MakerTokenType::Ibt
        || order.fail_safe_rate != 0
        || order.implied_rate <= 0
        || order.implied_rate > c.max_implied_rate
        || order.expiry > c.maturity
    {
        fail(env, Error::BadOrder);
    }
    let size = fillable(env, &c, &order);
    if size == 0 {
        fail(env, Error::OrderNotFillable);
    }
    // Dead entries go. Two orders against one balance would be counted twice.
    let live = |key: Key| {
        let held = listed(env, &key)?;
        let size = fillable(env, &c, &held);
        if size == 0 {
            return None;
        }
        if !replace && held.maker == order.maker {
            fail(env, Error::BadOrder);
        }
        Some((held, size))
    };
    let mut price = live(Key::BestPrice(buy));
    let mut largest = live(Key::LargestFunded(buy));
    // Only `replace_order` gets here with a listing of the maker's own.
    let own = |slot: &Option<(Order, i128)>| {
        slot.as_ref()
            .is_some_and(|(held, _)| held.maker == order.maker)
    };
    if own(&price) {
        price = None;
    }
    if own(&largest) {
        largest = Some((order.clone(), size));
    } else {
        // A lone order holds the size place, so that a later one needs twice its size to take it.
        if largest.is_none() {
            largest = price.take();
        }
        let takes_size = largest.as_ref().is_none_or(|(_, held)| size / 2 >= *held);
        // Whoever does not get the size place competes for the price place.
        let challenger = if takes_size {
            largest.replace((order.clone(), size))
        } else {
            Some((order.clone(), size))
        };
        if let Some(challenger) = challenger {
            if price
                .as_ref()
                .is_none_or(|(held, _)| better(buy, &challenger.0, held))
            {
                price = Some(challenger);
            } else if !takes_size {
                fail(env, Error::BookFull);
            }
        }
    }
    for (key, slot) in [
        (Key::BestPrice(buy), price),
        (Key::LargestFunded(buy), largest),
    ] {
        match slot {
            Some((o, _)) => env.storage().instance().set(&key, &o),
            None => env.storage().instance().remove(&key),
        }
    }
    Posted {
        order_id: EngineClient::new(env, &c.engine).hash_order(&order),
        maker: order.maker,
    }
    .publish(env);
}

#[contract]
pub struct SpectraVenue;

#[contractimpl]
impl SpectraVenue {
    /// The market is fixed here: a registered PT on the base asset, with the stated wrapper and maturity.
    pub fn __constructor(env: Env, vault: Address, base: Address, receipt: Address, setup: Setup) {
        let Setup {
            registry,
            engine,
            wrapper,
            receipt_hash,
            engine_hash,
            wrapper_hash,
            maturity,
            max_implied_rate,
            min_order,
        } = setup;
        let now = env.ledger().timestamp();
        if receipt == base
            || maturity <= now
            || maturity - now > MAX_TERM
            || !(1..=ONE).contains(&max_implied_rate)
            || min_order <= 0
        {
            fail(&env, Error::BadConfig);
        }
        if !RegistryClient::new(&env, &registry).is_registered_pt(&receipt) {
            fail(&env, Error::UnapprovedMarket);
        }
        check_code(&env, &receipt, &receipt_hash);
        check_code(&env, &engine, &engine_hash);
        check_code(&env, &wrapper, &wrapper_hash);
        let pt = PtClient::new(&env, &receipt);
        if pt.underlying() != base
            || pt.get_ibt() != wrapper
            || pt.maturity() != maturity
            || EngineClient::new(&env, &engine).get_registry() != registry
        {
            fail(&env, Error::UnapprovedMarket);
        }
        env.storage().instance().set(
            &Key::Config,
            &Config {
                vault,
                base,
                receipt,
                registry,
                engine,
                wrapper,
                receipt_hash,
                engine_hash,
                wrapper_hash,
                maturity,
                max_implied_rate,
                min_order,
            },
        );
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

    pub fn params(env: Env) -> Config {
        config(&env)
    }

    /// Listed orders: (maker sells PT, maker buys PT), best price first. Entries may be dead.
    pub fn orders(env: Env) -> (Vec<Order>, Vec<Order>) {
        (book(&env, true), book(&env, false))
    }

    /// Lists an order already registered in the engine. Permissionless. Each side has one place for the
    /// largest funded order and one for the best price, and a maker has one listing per side. The size place
    /// changes hands only to at least twice the funded size, whatever the price, so small orders cannot hold
    /// both places. The price place goes to a strictly better price; an order leaving the size place competes
    /// for it. Both need `min_order`; a dead order frees its place.
    pub fn post_order(env: Env, order: Order) {
        list(&env, order, false);
    }

    /// `post_order` with the maker's authorization: `order` also replaces the maker's own listing on that
    /// side, so that nobody else decides which of a maker's orders is listed. A replaced order in the size
    /// place leaves the new one there. It is never refused with `BookFull` while the maker is listed.
    pub fn replace_order(env: Env, order: Order) {
        order.maker.require_auth();
        list(&env, order, true);
    }

    /// Buys PT with up to `amount` of the base asset; what the listed orders cannot absorb goes back.
    pub fn enter(env: Env, amount: i128) -> i128 {
        let c = config(&env);
        c.vault.require_auth();
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        if env.ledger().timestamp() >= c.maturity {
            fail(&env, Error::Matured);
        }
        check_code(&env, &c.receipt, &c.receipt_hash);
        check_code(&env, &c.engine, &c.engine_hash);
        check_code(&env, &c.wrapper, &c.wrapper_hash);

        let me = env.current_contract_address();
        let base = token::Client::new(&env, &c.base);
        let base_before = base.balance(&me);
        let receipt_before = balance(&env, &c.receipt, &me);
        let ibt_before = balance(&env, &c.wrapper, &me);
        base.transfer(&c.vault, &me, &amount);

        let wrapper = WrapperClient::new(&env, &c.wrapper);
        let market = Market::read(&env, &c);
        let full = wrapper.preview_deposit(&amount);
        let need = planned(&env, &c, &market, full, true);
        if need == 0 {
            fail(&env, Error::NoLiquidity);
        }
        // Wrap only what the orders can absorb, so nearly all unused base is returned untouched.
        let assets = if need >= full {
            amount
        } else {
            (math(&env, mul_div_ceil(&env, need, amount, full)) + 2).min(amount)
        };
        allow_pull(&env, &c.base, &c.wrapper, assets);
        wrapper.deposit(&assets, &me, &me, &me);
        let shares = balance(&env, &c.wrapper, &me) - ibt_before;

        fill(&env, &c, &market, &c.wrapper, shares, true);

        // Shares no order took go back to base: the vault has no way to use wrapper shares.
        let spare = balance(&env, &c.wrapper, &me) - ibt_before;
        if spare > 0 && wrapper.try_redeem(&spare, &me, &me, &me).is_err() {
            // Too little to redeem.
            token::Client::new(&env, &c.wrapper).transfer(&me, &c.vault, &spare);
        }
        let unused = base.balance(&me) - base_before;
        if unused > 0 {
            base.transfer(&me, &c.vault, &unused);
        }
        let out = balance(&env, &c.receipt, &me) - receipt_before;
        if out <= 0 {
            fail(&env, Error::BadEffect);
        }
        token::Client::new(&env, &c.receipt).transfer(&me, &c.vault, &out);
        Entered {
            base_spent: amount - unused,
            receipt_out: out,
        }
        .publish(&env);
        out
    }

    /// Redeems at maturity; before it, sells into the listed orders and returns the PT they cannot absorb.
    /// No external code hash is required here, so a changed contract cannot trap members.
    pub fn exit(env: Env, receipt_amount: i128) -> i128 {
        let c = config(&env);
        c.vault.require_auth();
        if receipt_amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        let me = env.current_contract_address();
        let base = token::Client::new(&env, &c.base);
        let receipt = token::Client::new(&env, &c.receipt);
        let base_before = base.balance(&me);
        let receipt_before = receipt.balance(&me);
        receipt.transfer(&c.vault, &me, &receipt_amount);

        if env.ledger().timestamp() >= c.maturity {
            PtClient::new(&env, &c.receipt).redeem(&me, &receipt_amount, &me, &me);
        } else {
            let ibt_before = balance(&env, &c.wrapper, &me);
            let market = Market::read(&env, &c);
            if planned(&env, &c, &market, receipt_amount, false) == 0 {
                fail(&env, Error::NoLiquidity);
            }
            fill(&env, &c, &market, &c.receipt, receipt_amount, false);
            let shares = balance(&env, &c.wrapper, &me) - ibt_before;
            if shares <= 0 {
                fail(&env, Error::BadEffect);
            }
            WrapperClient::new(&env, &c.wrapper).redeem(&shares, &me, &me, &me);
        }

        let unsold = receipt.balance(&me) - receipt_before;
        if unsold > 0 {
            receipt.transfer(&me, &c.vault, &unsold);
        }
        let out = base.balance(&me) - base_before;
        if out <= 0 {
            fail(&env, Error::BadEffect);
        }
        base.transfer(&me, &c.vault, &out);
        Exited {
            receipt_in: receipt_amount - unsold,
            base_out: out,
        }
        .publish(&env);
        out
    }

    /// After maturity: the redeemable base amount. Before: that amount discounted at `max_implied_rate`.
    /// Rounded down. Fails when the PT cannot preview a redemption (paused, insolvent wrapper).
    pub fn value(env: Env, receipt_amount: i128) -> i128 {
        let c = config(&env);
        if receipt_amount < 0 {
            fail(&env, Error::BadAmount);
        }
        if receipt_amount == 0 {
            return 0;
        }
        let redeemable = PtClient::new(&env, &c.receipt).preview_redeem(&receipt_amount);
        let now = env.ledger().timestamp();
        if now >= c.maturity {
            return redeemable;
        }
        let f = math(&env, factor(&env, c.max_implied_rate, c.maturity - now));
        math(&env, mul_div_floor(&env, redeemable, ONE, f + slack(f)))
    }

    /// PT that can be exited now: bounded by the wrapper's serviceable liquidity after maturity and by the
    /// funded listed orders before it.
    pub fn max_exit(env: Env, receipt_amount: i128) -> i128 {
        let c = config(&env);
        if receipt_amount <= 0 {
            return 0;
        }
        if env.ledger().timestamp() >= c.maturity {
            let pt = PtClient::new(&env, &c.receipt);
            let needed = pt.preview_redeem_for_ibt(&receipt_amount);
            let serviceable = WrapperClient::new(&env, &c.wrapper).max_redeem(&c.receipt);
            if needed <= serviceable {
                receipt_amount
            } else {
                math(
                    &env,
                    mul_div_floor(&env, receipt_amount, serviceable, needed),
                )
            }
        } else {
            let market = Market::read(&env, &c);
            planned(&env, &c, &market, receipt_amount, false)
        }
    }
}
