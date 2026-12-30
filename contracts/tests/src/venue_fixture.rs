//! LOCAL_UNIT only. A configurable, deliberately misbehaving venue for `docs/architecture/VENUES.md`.
//! The price is set by the test, the "external protocol" is a box of base asset, and the receipt is a
//! Stellar Asset Contract the venue may mint. It is not DeFindex, Spectra or Soroswap and says nothing
//! about them.

use soroban_sdk::{
    contract, contractimpl, contracttype, token, vec, Address, Env, IntoVal, InvokeError, Symbol,
    Val, Vec,
};
use sync_common::{mul_div_floor, Venue};

/// Price of one receipt atom in base atoms, scaled by 1e12.
pub const ONE: i128 = 1_000_000_000_000;

/// Re-entry attempts.
pub const REENTER_NEVER: u32 = 0;
/// From `enter` and `exit`, catching the failure.
pub const REENTER_TRADE_CAUGHT: u32 = 1;
/// From `enter` and `exit`, not catching it.
pub const REENTER_TRADE: u32 = 2;
/// From `value`, not catching it.
pub const REENTER_VALUE: u32 = 3;

/// All zero and `false` except `deliver_bps` and `max_exit` is an honest venue.
#[contracttype]
#[derive(Clone, Debug)]
pub struct Behaviour {
    /// Share of the fair output delivered to the vault. 10000 is honest, 0 keeps the funds.
    pub deliver_bps: u32,
    /// Share of the input returned unused.
    pub refund_bps: u32,
    /// Pulled on top of the requested input (the vault does not authorize it).
    pub pull_extra: i128,
    /// Added to the return value of `enter` and `exit`.
    pub lie: i128,
    /// Receipts (on `enter`) or base (on `exit`) given on top of the fair output.
    pub gift: i128,
    /// Receipt atoms that can be exited now.
    pub max_exit: i128,
    /// `max_exit` answers with the limit even when fewer receipts were asked about.
    pub over_report: bool,
    pub panic_value: bool,
    /// Every function of the venue panics.
    pub dead: bool,
    pub negative_value: bool,
    pub reenter: u32,
    /// Request id used for the `execute_redeem` re-entry attempt.
    pub reenter_request: u64,
}

impl Behaviour {
    pub fn honest() -> Self {
        Behaviour {
            deliver_bps: 10_000,
            refund_bps: 0,
            pull_extra: 0,
            lie: 0,
            gift: 0,
            max_exit: i128::MAX,
            over_report: false,
            panic_value: false,
            dead: false,
            negative_value: false,
            reenter: REENTER_NEVER,
            reenter_request: 0,
        }
    }
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Vault,
    Base,
    Receipt,
    Reserve,
    Price,
    Behaviour,
    Refused,
}

/// Holds the base asset the venue has "invested", so the venue itself holds nothing between calls.
#[contract]
pub struct FixtureReserve;

#[contractimpl]
impl FixtureReserve {
    pub fn __constructor(env: Env, venue: Address) {
        env.storage().instance().set(&Key::Vault, &venue);
    }

    pub fn pay(env: Env, asset: Address, to: Address, amount: i128) {
        let venue: Address = env.storage().instance().get(&Key::Vault).unwrap();
        venue.require_auth();
        token::Client::new(&env, &asset).transfer(&env.current_contract_address(), &to, &amount);
    }
}

#[contract]
pub struct FixtureVenue;

fn addr(env: &Env, k: Key) -> Address {
    env.storage().instance().get(&k).unwrap()
}

fn behaviour(env: &Env) -> Behaviour {
    env.storage().instance().get(&Key::Behaviour).unwrap()
}

fn alive(env: &Env) {
    assert!(!behaviour(env).dead, "the venue is dead");
}

fn price(env: &Env) -> i128 {
    env.storage().instance().get(&Key::Price).unwrap()
}

fn share(env: &Env, a: i128, bps: u32) -> i128 {
    mul_div_floor(env, a, bps as i128, 10_000).unwrap()
}

/// Tries to call back into the vault. The host must refuse.
fn reenter(env: &Env, b: &Behaviour) {
    let vault = addr(env, Key::Vault);
    let calls: [(&str, Vec<Val>); 2] = [
        ("valuation", vec![env]),
        ("execute_redeem", vec![env, b.reenter_request.into_val(env)]),
    ];
    for (f, args) in calls {
        let f = Symbol::new(env, f);
        if b.reenter == REENTER_TRADE_CAUGHT {
            let r = env.try_invoke_contract::<Val, InvokeError>(&vault, &f, args);
            assert!(r.is_err(), "the vault was re-entered");
            let n: u32 = env.storage().instance().get(&Key::Refused).unwrap_or(0);
            env.storage().instance().set(&Key::Refused, &(n + 1));
        } else {
            env.invoke_contract::<Val>(&vault, &f, args);
        }
    }
}

#[contractimpl]
impl Venue for FixtureVenue {
    fn vault(env: Env) -> Address {
        alive(&env);
        addr(&env, Key::Vault)
    }
    fn base(env: Env) -> Address {
        alive(&env);
        addr(&env, Key::Base)
    }
    fn receipt(env: Env) -> Address {
        alive(&env);
        addr(&env, Key::Receipt)
    }

    fn enter(env: Env, amount: i128) -> i128 {
        alive(&env);
        let vault = addr(&env, Key::Vault);
        vault.require_auth();
        let b = behaviour(&env);
        let me = env.current_contract_address();
        let base = token::Client::new(&env, &addr(&env, Key::Base));
        base.transfer(&vault, &me, &(amount + b.pull_extra));
        if b.reenter == REENTER_TRADE || b.reenter == REENTER_TRADE_CAUGHT {
            reenter(&env, &b);
        }
        let refund = share(&env, amount, b.refund_bps);
        if refund > 0 {
            base.transfer(&me, &vault, &refund);
        }
        let used = amount + b.pull_extra - refund;
        if used > 0 {
            base.transfer(&me, addr(&env, Key::Reserve), &used);
        }
        let fair = mul_div_floor(&env, used, ONE, price(&env)).unwrap();
        let out = share(&env, fair, b.deliver_bps) + b.gift;
        if out > 0 {
            token::StellarAssetClient::new(&env, &addr(&env, Key::Receipt)).mint(&vault, &out);
        }
        out + b.lie
    }

    fn exit(env: Env, receipt_amount: i128) -> i128 {
        alive(&env);
        let vault = addr(&env, Key::Vault);
        vault.require_auth();
        let b = behaviour(&env);
        let me = env.current_contract_address();
        let receipt = token::Client::new(&env, &addr(&env, Key::Receipt));
        receipt.transfer(&vault, &me, &(receipt_amount + b.pull_extra));
        if b.reenter == REENTER_TRADE || b.reenter == REENTER_TRADE_CAUGHT {
            reenter(&env, &b);
        }
        let refund = share(&env, receipt_amount, b.refund_bps);
        if refund > 0 {
            receipt.transfer(&me, &vault, &refund);
        }
        let used = receipt_amount + b.pull_extra - refund;
        if used > 0 {
            receipt.burn(&me, &used);
        }
        let fair = mul_div_floor(&env, used, price(&env), ONE).unwrap();
        let out = share(&env, fair, b.deliver_bps) + b.gift;
        if out > 0 {
            FixtureReserveClient::new(&env, &addr(&env, Key::Reserve)).pay(
                &addr(&env, Key::Base),
                &vault,
                &out,
            );
        }
        out + b.lie
    }

    fn value(env: Env, receipt_amount: i128) -> i128 {
        alive(&env);
        let b = behaviour(&env);
        assert!(!b.panic_value, "the venue cannot price");
        if b.reenter == REENTER_VALUE {
            reenter(&env, &b);
        }
        if b.negative_value {
            return -1;
        }
        mul_div_floor(&env, receipt_amount, price(&env), ONE).unwrap()
    }

    fn max_exit(env: Env, receipt_amount: i128) -> i128 {
        alive(&env);
        let b = behaviour(&env);
        if b.over_report {
            b.max_exit
        } else {
            receipt_amount.min(b.max_exit)
        }
    }
}

#[contractimpl]
impl FixtureVenue {
    pub fn __constructor(
        env: Env,
        vault: Address,
        base: Address,
        receipt: Address,
        reserve: Address,
    ) {
        let s = env.storage().instance();
        s.set(&Key::Vault, &vault);
        s.set(&Key::Base, &base);
        s.set(&Key::Receipt, &receipt);
        s.set(&Key::Reserve, &reserve);
        s.set(&Key::Price, &ONE);
        s.set(&Key::Behaviour, &Behaviour::honest());
    }

    pub fn set_price(env: Env, price: i128) {
        env.storage().instance().set(&Key::Price, &price);
    }
    pub fn price(env: Env) -> i128 {
        price(&env)
    }
    pub fn set_behaviour(env: Env, b: Behaviour) {
        env.storage().instance().set(&Key::Behaviour, &b);
    }
    pub fn set_receipt(env: Env, receipt: Address) {
        env.storage().instance().set(&Key::Receipt, &receipt);
    }
    pub fn reserve(env: Env) -> Address {
        addr(&env, Key::Reserve)
    }
    /// Re-entry attempts the host refused.
    pub fn refused(env: Env) -> u32 {
        env.storage().instance().get(&Key::Refused).unwrap_or(0)
    }
}

/// Deploys a venue for `vault` with a fresh receipt token that the venue administers. Uses
/// `mock_all_auths` for that setup only and clears the mocks afterwards.
#[cfg(not(target_family = "wasm"))]
pub fn deploy(env: &Env, vault: &Address, base: &Address) -> Address {
    use soroban_sdk::testutils::Address as _;
    let admin = Address::generate(env);
    let receipt = env.register_stellar_asset_contract_v2(admin).address();
    let venue = Address::generate(env);
    let reserve = env.register(FixtureReserve, (venue.clone(),));
    env.register_at(
        &venue,
        FixtureVenue,
        (vault.clone(), base.clone(), receipt.clone(), reserve),
    );
    env.mock_all_auths();
    token::StellarAssetClient::new(env, &receipt).set_admin(&venue);
    env.set_auths(&[]);
    venue
}
