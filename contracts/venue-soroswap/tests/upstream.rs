//! LOCAL_UPSTREAM: the pinned upstream Soroswap router, factory and pair WASM in the local host, with Stellar
//! Asset Contract tokens. The oracles and the vault are fixtures (LOCAL_UNIT) and are named `Fixture*`.
//! No auth is mocked for any call under test: the fixture vault authorizes exactly what the group vault does.

use soroban_sdk::auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{
    contract, contractimpl, contracttype, vec, Address, BytesN, Env, IntoVal, Symbol, Val, Vec,
    I256,
};
use sync_venue_soroswap::{
    Asset, Config, Error, PriceData, Round, SoroswapVenue, SoroswapVenueClient,
};

const ROUTER: &[u8] = include_bytes!("../testdata/router.wasm");
const FACTORY: &[u8] = include_bytes!("../testdata/factory.wasm");
const PAIR: &[u8] = include_bytes!("../testdata/pair.wasm");

const NOW: u64 = 1_800_000_000;
const UNIT: i128 = 10_000_000;
/// Fixture prices: XLM 0.25 USD, USDC 1 USD, so one USDC buys four XLM.
const XLM_14: i128 = 25_000_000_000_000;
const USDC_14: i128 = 100_000_000_000_000;

#[contract]
struct FixtureReflector;
#[contracttype]
enum RKey {
    Price(Symbol),
}
#[contractimpl]
impl FixtureReflector {
    pub fn set(env: Env, asset: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&RKey::Price(asset), &PriceData { price, timestamp });
    }
    pub fn clear(env: Env, asset: Symbol) {
        env.storage().instance().remove(&RKey::Price(asset));
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(s) => env.storage().instance().get(&RKey::Price(s)),
            Asset::Stellar(_) => None,
        }
    }
}

#[contract]
struct FixtureChainlink;
#[contractimpl]
impl FixtureChainlink {
    pub fn set(env: Env, id: BytesN<32>, answer: i128, timestamp: u64) {
        let round = Round {
            answer: I256::from_i128(&env, answer),
            round_id: 1,
            timestamp,
        };
        env.storage().instance().set(&id, &round);
    }
    pub fn latest_round(env: Env, data_id: BytesN<32>, _decimals: u32) -> Round {
        env.storage().instance().get(&data_id).unwrap()
    }
}

#[contract]
struct FixtureVault;
#[contractimpl]
impl FixtureVault {
    pub fn enter(env: Env, venue: Address, token: Address, amount: i128) -> i128 {
        authorize_one_transfer(&env, &venue, &token, amount);
        SoroswapVenueClient::new(&env, &venue).enter(&amount)
    }
    pub fn exit(env: Env, venue: Address, token: Address, amount: i128) -> i128 {
        authorize_one_transfer(&env, &venue, &token, amount);
        SoroswapVenueClient::new(&env, &venue).exit(&amount)
    }
}
fn authorize_one_transfer(env: &Env, venue: &Address, token: &Address, amount: i128) {
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (env.current_contract_address(), venue.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}

/// A dishonest router: takes the input, delivers `deliver` output atoms and reports a large amount.
#[contract]
struct FixtureShortRouter;
#[contractimpl]
impl FixtureShortRouter {
    pub fn set(env: Env, factory: Address, pair: Address, deliver: i128, extra_pull: i128) {
        env.storage().instance().set(
            &Symbol::new(&env, "cfg"),
            &(factory, pair, deliver, extra_pull),
        );
    }
    pub fn get_factory(env: Env) -> Address {
        Self::load(&env).0
    }
    pub fn router_pair_for(env: Env, _a: Address, _b: Address) -> Address {
        Self::load(&env).1
    }
    pub fn swap_exact_tokens_for_tokens(
        env: Env,
        amount_in: i128,
        _amount_out_min: i128,
        path: Vec<Address>,
        to: Address,
        _deadline: u64,
    ) -> Vec<i128> {
        let (_, pair, deliver, extra) = Self::load(&env);
        TokenClient::new(&env, &path.get(0).unwrap()).transfer(&to, &pair, &(amount_in + extra));
        TokenClient::new(&env, &path.get(1).unwrap()).transfer(
            &env.current_contract_address(),
            &to,
            &deliver,
        );
        vec![&env, amount_in, i128::MAX]
    }
    fn load(env: &Env) -> (Address, Address, i128, i128) {
        env.storage()
            .instance()
            .get(&Symbol::new(env, "cfg"))
            .unwrap()
    }
}

struct World {
    env: Env,
    usdc: Address,
    xlm: Address,
    router: Address,
    factory: Address,
    pair: Address,
    reflector: Address,
    chainlink: Address,
    vault: Address,
    venue: Address,
    cfg: Config,
}

fn hash_of(a: &Address) -> BytesN<32> {
    match a.executable() {
        Some(soroban_sdk::Executable::Wasm(h)) => h,
        _ => panic!("not a wasm contract"),
    }
}

impl World {
    /// A pool priced exactly at the fixture oracle, one million USDC deep.
    fn new() -> World {
        let env = Env::default();
        env.ledger().set_timestamp(NOW);
        env.cost_estimate().budget().reset_unlimited();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let usdc = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let xlm = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();

        let pair_hash = env.deployer().upload_contract_wasm(PAIR);
        let factory = env.register(FACTORY, ());
        let router = env.register(ROUTER, ());
        let call = |c: &Address, f: &str, a: Vec<Val>| {
            env.invoke_contract::<Val>(c, &Symbol::new(&env, f), a)
        };
        call(
            &factory,
            "initialize",
            (admin.clone(), pair_hash.clone()).into_val(&env),
        );
        call(&router, "initialize", (factory.clone(),).into_val(&env));

        let lp = Address::generate(&env);
        let (usdc_liq, xlm_liq) = (1_000_000 * UNIT, 4_000_000 * UNIT);
        StellarAssetClient::new(&env, &usdc).mint(&lp, &usdc_liq);
        StellarAssetClient::new(&env, &xlm).mint(&lp, &xlm_liq);
        call(
            &router,
            "add_liquidity",
            (
                usdc.clone(),
                xlm.clone(),
                usdc_liq,
                xlm_liq,
                0i128,
                0i128,
                lp.clone(),
                NOW + 100,
            )
                .into_val(&env),
        );
        let pair: Address = env.invoke_contract(
            &router,
            &Symbol::new(&env, "router_pair_for"),
            (usdc.clone(), xlm.clone()).into_val(&env),
        );

        let reflector = env.register(FixtureReflector, ());
        let chainlink = env.register(FixtureChainlink, ());
        let vault = env.register(FixtureVault, ());
        let cfg = Config {
            router: router.clone(),
            router_hash: hash_of(&router),
            factory: factory.clone(),
            factory_hash: hash_of(&factory),
            pair: pair.clone(),
            pair_hash,
            reflector: reflector.clone(),
            reflector_hash: hash_of(&reflector),
            reflector_base: Symbol::new(&env, "USDC"),
            reflector_receipt: Symbol::new(&env, "XLM"),
            reflector_max_age: 900,
            chainlink: chainlink.clone(),
            chainlink_hash: hash_of(&chainlink),
            chainlink_base: BytesN::from_array(&env, &[1; 32]),
            chainlink_receipt: BytesN::from_array(&env, &[2; 32]),
            chainlink_max_age: 90_000,
            max_divergence_bps: 200,
            max_slippage_bps: 100,
        };
        let venue = env.register(
            SoroswapVenue,
            (vault.clone(), usdc.clone(), xlm.clone(), cfg.clone()),
        );
        StellarAssetClient::new(&env, &usdc).mint(&vault, &(1_000 * UNIT));
        let w = World {
            env,
            usdc,
            xlm,
            router,
            factory,
            pair,
            reflector,
            chainlink,
            vault,
            venue,
            cfg,
        };
        w.prices(XLM_14, NOW);
        // From here on nothing is mocked.
        w.env.set_auths(&[]);
        w
    }

    fn prices(&self, xlm_14: i128, at: u64) {
        let r = FixtureReflectorClient::new(&self.env, &self.reflector);
        r.set(&self.cfg.reflector_receipt, &xlm_14, &at);
        r.set(&self.cfg.reflector_base, &USDC_14, &at);
        let c = FixtureChainlinkClient::new(&self.env, &self.chainlink);
        c.set(&self.cfg.chainlink_receipt, &(xlm_14 * 10_000), &at);
        c.set(&self.cfg.chainlink_base, &(USDC_14 * 10_000), &at);
    }

    fn client(&self) -> SoroswapVenueClient<'_> {
        SoroswapVenueClient::new(&self.env, &self.venue)
    }
    fn buy(&self, amount: i128) -> Result<i128, soroban_sdk::Error> {
        flat(FixtureVaultClient::new(&self.env, &self.vault).try_enter(
            &self.venue,
            &self.usdc,
            &amount,
        ))
    }
    fn sell(&self, amount: i128) -> Result<i128, soroban_sdk::Error> {
        flat(FixtureVaultClient::new(&self.env, &self.vault).try_exit(
            &self.venue,
            &self.xlm,
            &amount,
        ))
    }
    fn bal(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.env, token).balance(who)
    }
    /// A third party trades `amount` of `token_in` straight into the pool, moving its price.
    fn whale(&self, token_in: &Address, token_out: &Address, amount: i128) {
        let who = Address::generate(&self.env);
        self.env.mock_all_auths();
        StellarAssetClient::new(&self.env, token_in).mint(&who, &amount);
        let path = vec![&self.env, token_in.clone(), token_out.clone()];
        let _: Val = self.env.invoke_contract(
            &self.router,
            &Symbol::new(&self.env, "swap_exact_tokens_for_tokens"),
            (
                amount,
                0i128,
                path,
                who,
                self.env.ledger().timestamp() + 100,
            )
                .into_val(&self.env),
        );
        self.env.set_auths(&[]);
    }
    fn donate(&self, token: &Address, amount: i128) {
        self.env.mock_all_auths();
        StellarAssetClient::new(&self.env, token).mint(&self.venue, &amount);
        self.env.set_auths(&[]);
    }
    /// A second venue over the same vault with a different configuration.
    fn redeploy(&mut self, cfg: Config) {
        self.venue = self.env.register(
            SoroswapVenue,
            (
                self.vault.clone(),
                self.usdc.clone(),
                self.xlm.clone(),
                cfg.clone(),
            ),
        );
        self.cfg = cfg;
    }
}

fn flat<T, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Result<T, soroban_sdk::Error> {
    match r {
        Ok(v) => Ok(v.unwrap()),
        Err(Ok(e)) => Err(e),
        Err(Err(e)) => panic!("{e:?}"),
    }
}
fn err(e: Error) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(e as u32)
}
/// Error of a `try_` call on the venue itself.
fn venue_err<T: core::fmt::Debug, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> soroban_sdk::Error {
    r.unwrap_err().unwrap()
}

#[test]
fn buy_and_sell_reconcile_and_leave_nothing_in_the_venue() {
    let w = World::new();
    let spent = 100 * UNIT;
    let got = w.buy(spent).unwrap();
    assert_eq!(w.bal(&w.usdc, &w.vault), 900 * UNIT);
    assert_eq!(w.bal(&w.xlm, &w.vault), got);
    assert!(got > 396 * UNIT && got < 400 * UNIT, "{got}");
    assert_eq!((w.bal(&w.usdc, &w.venue), w.bal(&w.xlm, &w.venue)), (0, 0));
    // Oracle value, not pool value: exactly a quarter, rounded down.
    assert_eq!(w.client().value(&got), got / 4);
    assert!(w.client().value(&got) >= spent * 99 / 100);
    assert_eq!(w.client().max_exit(&got), got);
    let back = w.sell(got).unwrap();
    assert_eq!(w.bal(&w.usdc, &w.vault), 900 * UNIT + back);
    assert_eq!(w.bal(&w.xlm, &w.vault), 0);
    assert_eq!((w.bal(&w.usdc, &w.venue), w.bal(&w.xlm, &w.venue)), (0, 0));
}

#[test]
fn a_moved_pool_refuses_the_trade_and_cannot_move_value() {
    let w = World::new();
    let before = w.client().value(&(400 * UNIT));
    // A sandwich front leg: about 2 % against the buyer.
    w.whale(&w.usdc, &w.xlm, 10_000 * UNIT);
    assert!(w.buy(100 * UNIT).is_err());
    assert_eq!(w.bal(&w.usdc, &w.vault), 1_000 * UNIT);
    assert_eq!(w.client().value(&(400 * UNIT)), before);
    // The same move favours a seller, and pushing back the other way refuses the sale.
    w.whale(&w.xlm, &w.usdc, 400_000 * UNIT);
    let w2 = World::new();
    let got = w2.buy(100 * UNIT).unwrap();
    w2.whale(&w2.xlm, &w2.usdc, 100_000 * UNIT);
    assert!(w2.sell(got).is_err());
    assert_eq!(w2.bal(&w2.xlm, &w2.vault), got);
    assert_eq!(w2.client().max_exit(&got), 0);
}

#[test]
fn max_exit_is_the_part_the_pool_can_fill_at_the_floor() {
    let w = World::new();
    // 400 000 XLM against a 4 000 000 XLM pool is far more than 1 % impact.
    let asked = 400_000 * UNIT;
    let fit = w.client().max_exit(&asked);
    assert!(fit > 0 && fit < asked, "{fit}");
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.xlm).mint(&w.vault, &asked);
    w.env.set_auths(&[]);
    assert!(w.sell(fit + fit / 100).is_err());
    assert!(w.sell(fit).is_ok());
}

#[test]
fn unpriceable_fails_closed() {
    let w = World::new();
    let got = w.buy(100 * UNIT).unwrap();
    let check = |w: &World, e: Error| {
        assert_eq!(venue_err(w.client().try_value(&got)), err(e));
        assert_eq!(venue_err(w.client().try_max_exit(&got)), err(e));
        assert_eq!(w.buy(UNIT), Err(err(e)));
        assert_eq!(w.sell(got), Err(err(e)));
        // Holding nothing needs no price.
        assert_eq!(w.client().value(&0), 0);
    };
    w.env.ledger().set_timestamp(NOW + 901);
    check(&w, Error::PriceStale);
    w.env.ledger().set_timestamp(NOW + 900);
    assert!(w.client().try_value(&got).is_ok());

    w.env.ledger().set_timestamp(NOW);
    w.prices(XLM_14, NOW + 61);
    check(&w, Error::PriceInvalid);
    w.prices(0, NOW);
    check(&w, Error::PriceInvalid);

    w.prices(XLM_14, NOW);
    FixtureReflectorClient::new(&w.env, &w.reflector).clear(&w.cfg.reflector_receipt);
    check(&w, Error::PriceMissing);

    w.prices(XLM_14, NOW);
    let c = FixtureChainlinkClient::new(&w.env, &w.chainlink);
    c.set(
        &w.cfg.chainlink_receipt,
        &(XLM_14 * 10_000 * 103 / 100),
        &NOW,
    );
    check(&w, Error::PriceDivergence);
    // Within the limit the lower of the two is used.
    c.set(
        &w.cfg.chainlink_receipt,
        &(XLM_14 * 10_000 * 101 / 100),
        &NOW,
    );
    assert_eq!(w.client().value(&(400 * UNIT)), 100 * UNIT);
    c.set(
        &w.cfg.chainlink_receipt,
        &(XLM_14 * 10_000 * 99 / 100),
        &NOW,
    );
    assert_eq!(w.client().value(&(400 * UNIT)), 99 * UNIT);
    // A day-old Chainlink round is within its own age, an older one is not.
    c.set(
        &w.cfg.chainlink_receipt,
        &(XLM_14 * 10_000),
        &(NOW - 90_001),
    );
    check(&w, Error::PriceStale);
}

#[test]
fn unsolicited_tokens_are_neither_used_nor_paid_out() {
    let w = World::new();
    w.donate(&w.usdc, 7);
    w.donate(&w.xlm, 11 * UNIT);
    let got = w.buy(100 * UNIT).unwrap();
    assert_eq!(w.bal(&w.xlm, &w.vault), got);
    let back = w.sell(got).unwrap();
    assert_eq!(w.bal(&w.usdc, &w.vault), 900 * UNIT + back);
    assert_eq!(
        (w.bal(&w.usdc, &w.venue), w.bal(&w.xlm, &w.venue)),
        (7, 11 * UNIT)
    );
}

#[test]
fn only_the_vault_and_only_the_authorized_amount() {
    let w = World::new();
    // Called directly, without the vault: nothing authorizes it.
    assert!(w.client().try_enter(&UNIT).is_err());
    assert!(w.client().try_exit(&UNIT).is_err());
    assert_eq!(w.bal(&w.usdc, &w.vault), 1_000 * UNIT);
    assert_eq!(w.buy(0), Err(err(Error::BadAmount)));
    assert_eq!(w.buy(-1), Err(err(Error::BadAmount)));
    // Too small to carry a floor.
    assert_eq!(w.sell(1), Err(err(Error::Dust)));
}

#[test]
fn changed_code_blocks_entry_but_not_exit() {
    let mut w = World::new();
    let wrong = BytesN::from_array(&w.env, &[9; 32]);
    let base = w.cfg.clone();
    for bad in [
        Config {
            router_hash: wrong.clone(),
            ..base.clone()
        },
        Config {
            factory_hash: wrong.clone(),
            ..base.clone()
        },
        Config {
            pair_hash: wrong.clone(),
            ..base.clone()
        },
        Config {
            reflector_hash: wrong.clone(),
            ..base.clone()
        },
        Config {
            chainlink_hash: wrong.clone(),
            ..base.clone()
        },
    ] {
        w.redeploy(bad);
        assert_eq!(w.buy(UNIT), Err(err(Error::CodeMismatch)));
        w.env.mock_all_auths();
        StellarAssetClient::new(&w.env, &w.xlm).mint(&w.vault, &(4 * UNIT));
        w.env.set_auths(&[]);
        assert!(w.sell(4 * UNIT).is_ok());
    }
}

#[test]
fn a_router_that_delivers_less_or_takes_more_reverts() {
    let mut w = World::new();
    let router = w.env.register(FixtureShortRouter, ());
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.xlm).mint(&router, &(10_000 * UNIT));
    let set = |deliver: i128, extra: i128| {
        FixtureShortRouterClient::new(&w.env, &router).set(&w.factory, &w.pair, &deliver, &extra)
    };
    set(395 * UNIT, 0);
    let cfg = Config {
        router: router.clone(),
        router_hash: hash_of(&router),
        ..w.cfg.clone()
    };
    w.env.set_auths(&[]);
    w.redeploy(cfg);
    // 100 USDC must bring at least 396 XLM. 395 is reported as i128::MAX and still refused.
    assert_eq!(w.buy(100 * UNIT), Err(err(Error::MinOut)));
    let pull = |deliver, extra| {
        FixtureShortRouterClient::new(&w.env, &router).set(&w.factory, &w.pair, &deliver, &extra)
    };
    // Pulling one atom more than authorized is not covered by the venue's authorization.
    pull(400 * UNIT, 1);
    assert!(w.buy(100 * UNIT).is_err());
    assert_eq!(w.bal(&w.usdc, &w.vault), 1_000 * UNIT);
    pull(400 * UNIT, 0);
    assert_eq!(w.buy(100 * UNIT), Ok(400 * UNIT));
}

#[test]
fn a_route_that_no_longer_matches_is_refused() {
    let mut w = World::new();
    let other = Address::generate(&w.env);
    let cfg = Config {
        factory: other,
        factory_hash: w.cfg.factory_hash.clone(),
        ..w.cfg.clone()
    };
    w.redeploy(cfg);
    // The address is not the pinned code, so entry stops at the code check and exit at the route check.
    assert_eq!(w.buy(UNIT), Err(err(Error::CodeMismatch)));
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.xlm).mint(&w.vault, &(4 * UNIT));
    w.env.set_auths(&[]);
    assert_eq!(w.sell(4 * UNIT), Err(err(Error::RouteMismatch)));
}
