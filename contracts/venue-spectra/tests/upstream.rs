//! LOCAL_UPSTREAM: the real Sync mandate, authority and vault and the Spectra venue against the unmodified
//! Spectra Core WASM (fae56aa0, built by tests/integration/spectra/build-upstream.sh) and the real Blend v2
//! pool WASM, in the local host. Every clock change below is a LOCAL_CLOCK manipulation, not live maturity.
//! All order liquidity is created by the test itself (developer-controlled); its rates are not market rates.
//!
//! SPECTRA_WASM_DIR=<dir> cargo test -p sync-venue-spectra --features upstream -- --nocapture

#![allow(clippy::inconsistent_digit_grouping, clippy::too_many_arguments)]

use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};
use sync_common::{action, PoolRule};
use sync_group_vault::in_kind::ReceiptAmount;
use sync_tests::*;
use sync_venue_spectra::external::{MakerTokenType, Order, OrderType, PtClient};
use sync_venue_spectra::{Error, Setup, SpectraVenue, SpectraVenueClient};

mod pool {
    soroban_sdk::contractimport!(file = "../tests/wasm/pool.wasm");
}
mod backstop {
    soroban_sdk::contractimport!(file = "../tests/wasm/backstop.wasm");
}
mod emitter {
    soroban_sdk::contractimport!(file = "../tests/wasm/emitter.wasm");
}
mod factory {
    soroban_sdk::contractimport!(file = "../tests/wasm/pool_factory.wasm");
}
mod comet {
    soroban_sdk::contractimport!(file = "../tests/wasm/comet.wasm");
}
mod oracle {
    soroban_sdk::contractimport!(file = "../tests/wasm/oracle.wasm");
}

const DAY: u64 = 86_400;
const WAD: i128 = 1_000_000_000_000_000_000;
/// 10% a year: the venue's discount rate and listing ceiling.
const CAP: i128 = WAD / 10;
/// Engine fee: 1% of the implied rate.
const FEE: i128 = WAD / 100;

fn wasm(name: &str) -> std::vec::Vec<u8> {
    let dir = std::env::var("SPECTRA_WASM_DIR").expect("set SPECTRA_WASM_DIR");
    std::fs::read(format!("{dir}/{name}.wasm")).expect("run build-upstream.sh")
}

fn call<T: soroban_sdk::TryFromVal<Env, Val>>(
    e: &Env,
    contract: &Address,
    f: &str,
    args: Vec<Val>,
) -> T {
    e.invoke_contract(contract, &Symbol::new(e, f), args)
}

fn run(e: &Env, contract: &Address, f: &str, args: Vec<Val>) {
    e.invoke_contract::<Val>(contract, &Symbol::new(e, f), args);
}

/// A live Blend pool with `usdc` as a reserve.
fn blend(e: &Env, usdc: &Address) -> (Address, Address) {
    let admin = Address::generate(e);
    let sac = || {
        e.register_stellar_asset_contract_v2(admin.clone())
            .address()
    };
    let (blnd, lp_usdc, xlm) = (sac(), sac(), sac());
    let emitter_id = e.register(emitter::WASM, ());
    let backstop_id = Address::generate(e);
    let factory_id = Address::generate(e);
    let comet_id = e.register(comet::WASM, ());
    StellarAssetClient::new(e, &blnd).mint(&admin, &(1_000_0000000 * 2001));
    StellarAssetClient::new(e, &lp_usdc).mint(&admin, &(25_0000000 * 2001));
    let lp = comet::Client::new(e, &comet_id);
    lp.init(
        &admin,
        &vec![e, blnd.clone(), lp_usdc.clone()],
        &vec![e, 8000000, 2000000],
        &vec![e, 1_000_0000000, 25_0000000],
        &30000,
    );
    lp.join_pool(
        &199_900_0000000,
        &vec![e, 1_000_0000000 * 2000, 25_0000000 * 2000],
        &admin,
    );
    StellarAssetClient::new(e, &blnd).set_admin(&emitter_id);
    emitter::Client::new(e, &emitter_id).initialize(&blnd, &backstop_id, &comet_id);
    e.register_at(
        &backstop_id,
        backstop::WASM,
        (
            comet_id,
            emitter_id,
            blnd.clone(),
            lp_usdc,
            factory_id.clone(),
            Vec::<(Address, i128)>::new(e),
        ),
    );
    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    e.register_at(
        &factory_id,
        factory::WASM,
        (factory::PoolInitMeta {
            backstop: backstop_id.clone(),
            blnd_id: blnd,
            pool_hash,
        },),
    );
    let oracle_id = e.register(oracle::WASM, ());
    let o = oracle::Client::new(e, &oracle_id);
    o.set_data(
        &admin,
        &oracle::Asset::Other(Symbol::new(e, "USD")),
        &vec![
            e,
            oracle::Asset::Stellar(usdc.clone()),
            oracle::Asset::Stellar(xlm.clone()),
        ],
        &7,
        &300,
    );
    o.set_price(&vec![e, 1_0000000, 1_0000000], &e.ledger().timestamp());
    let pool_id = factory::Client::new(e, &factory_id).deploy(
        &admin,
        &String::from_str(e, "test"),
        &BytesN::<32>::random(e),
        &oracle_id,
        &1000000,
        &4,
        &0,
    );
    let p = pool::Client::new(e, &pool_id);
    let cfg = pool::ReserveConfig {
        decimals: 7,
        c_factor: 9000000,
        l_factor: 9000000,
        util: 7500000,
        max_util: 9500000,
        r_base: 100000,
        r_one: 500000,
        r_two: 5000000,
        r_three: 15000000,
        reactivity: 20,
        index: 0,
        supply_cap: 100_000_000_0000000,
        enabled: true,
    };
    for a in [usdc, &xlm] {
        p.queue_set_reserve(a, &cfg);
        p.set_reserve(a);
    }
    backstop::Client::new(e, &backstop_id).deposit(&admin, &pool_id, &50_000_0000000);
    p.set_status(&3);
    assert_eq!(p.update_status(), 1);
    (pool_id, xlm)
}

#[derive(Clone, Copy, PartialEq)]
enum Ibt {
    /// Spectra's Blend wrapper over a real Blend pool: 7 decimals, like USDC.
    Blend,
    /// Spectra's own mock IBT with 18 decimals, to separate PT decimals from the base asset's.
    Mock18,
}

struct W {
    h: H,
    factory: Address,
    engine: Address,
    wrapper: Address,
    pt: Address,
    yt: Address,
    maturity: u64,
    venue: Address,
    root: u64,
    /// Holds PT and YT and offers PT for sale.
    seller: Address,
    /// Holds wrapper shares and offers to buy PT.
    buyer: Address,
    salt: std::cell::Cell<u64>,
    /// PT atoms per base atom at par.
    pt_unit: i128,
}

fn hash_of(a: &Address) -> BytesN<32> {
    match a.executable() {
        Some(soroban_sdk::Executable::Wasm(h)) => h,
        other => panic!("{other:?}"),
    }
}

impl W {
    fn new(kind: Ibt, duration: u64) -> W {
        let mut h = H::with(Opts {
            activate: false,
            ..Opts::default()
        });
        let e = h.env.clone();
        let usdc = h.asset.clone();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let supplier = Address::generate(&e);
        StellarAssetClient::new(&e, &usdc).mint(&supplier, &(1_000_000 * UNIT));

        // Spectra: constructors bind the admin atomically.
        let registry = e.register(wasm("registry").as_slice(), (admin.clone(),));
        let factory = e.register(
            wasm("factory").as_slice(),
            (admin.clone(), registry.clone()),
        );
        let engine = e.register(
            wasm("limit_order_engine").as_slice(),
            (admin.clone(), admin.clone(), FEE, registry.clone()),
        );
        let pt_hash = e
            .deployer()
            .upload_contract_wasm(wasm("principal_token").as_slice());
        let yt_hash = e
            .deployer()
            .upload_contract_wasm(wasm("yield_token").as_slice());
        run(
            &e,
            &registry,
            "grant_role",
            (admin.clone(), factory.clone(), Symbol::new(&e, "FACTORY")).into_val(&e),
        );
        let settings: [(&str, Val); 5] = [
            ("set_pt_wasm_hash", pt_hash.into_val(&e)),
            ("set_yt_wasm_hash", yt_hash.into_val(&e)),
            ("set_factory", factory.into_val(&e)),
            ("set_fee_collector", admin.into_val(&e)),
            ("set_limit_order_engine", engine.into_val(&e)),
        ];
        for (f, v) in settings {
            run(&e, &registry, f, vec![&e, admin.into_val(&e), v]);
        }

        let wrapper = match kind {
            Ibt::Blend => {
                let (pool, xlm) = blend(&e, &usdc);
                let w = e.register(
                    wasm("blend_fungible_vault_wrapper").as_slice(),
                    (pool.clone(), usdc.clone(), admin.clone()),
                );
                // A borrower, so the Blend rate moves over time.
                let borrower = Address::generate(&e);
                StellarAssetClient::new(&e, &xlm).mint(&borrower, &(100_000 * UNIT));
                let p = pool::Client::new(&e, &pool);
                p.submit(
                    &supplier,
                    &supplier,
                    &supplier,
                    &vec![
                        &e,
                        pool::Request {
                            request_type: 0,
                            address: usdc.clone(),
                            amount: 10_000 * UNIT,
                        },
                    ],
                );
                p.submit(
                    &borrower,
                    &borrower,
                    &borrower,
                    &vec![
                        &e,
                        pool::Request {
                            request_type: 2,
                            address: xlm.clone(),
                            amount: 50_000 * UNIT,
                        },
                        pool::Request {
                            request_type: 4,
                            address: usdc.clone(),
                            amount: 6_000 * UNIT,
                        },
                    ],
                );
                w
            }
            Ibt::Mock18 => {
                let w = e.register(wasm("mock_ibt").as_slice(), ());
                run(
                    &e,
                    &w,
                    "initialize",
                    (
                        usdc.clone(),
                        String::from_str(&e, "Mock IBT"),
                        String::from_str(&e, "mIBT"),
                        18u32,
                    )
                        .into_val(&e),
                );
                w
            }
        };
        // PT refuses an empty wrapper.
        run(
            &e,
            &wrapper,
            "deposit",
            (
                100 * UNIT,
                supplier.clone(),
                supplier.clone(),
                supplier.clone(),
            )
                .into_val(&e),
        );

        let pt: Address = call(
            &e,
            &factory,
            "deploy_pt",
            (admin.clone(), wrapper.clone(), duration).into_val(&e),
        );
        let p = PtClient::new(&e, &pt);
        let yt = p.get_yt();
        let maturity = p.maturity();
        let pt_decimals = TokenClient::new(&e, &pt).decimals();

        let seller = Address::generate(&e);
        let buyer = Address::generate(&e);
        for who in [&seller, &buyer] {
            StellarAssetClient::new(&e, &usdc).mint(who, &(100_000 * UNIT));
        }
        let live = e.ledger().sequence() + 2_000_000;
        // Seller: USDC into PT + YT, keeps the YT.
        TokenClient::new(&e, &usdc).approve(&seller, &pt, &(2_000 * UNIT), &live);
        run(
            &e,
            &pt,
            "deposit",
            (seller.clone(), 2_000 * UNIT, seller.clone(), seller.clone()).into_val(&e),
        );
        let have = TokenClient::new(&e, &pt).balance(&seller);
        TokenClient::new(&e, &pt).approve(&seller, &engine, &have, &live);
        // Buyer: USDC into wrapper shares.
        run(
            &e,
            &wrapper,
            "deposit",
            (2_000 * UNIT, buyer.clone(), buyer.clone(), buyer.clone()).into_val(&e),
        );
        let shares = TokenClient::new(&e, &wrapper).balance(&buyer);
        TokenClient::new(&e, &wrapper).approve(&buyer, &engine, &shares, &live);

        let venue = e.register(
            SpectraVenue,
            (
                h.vault.clone(),
                usdc.clone(),
                pt.clone(),
                Setup {
                    registry: registry.clone(),
                    engine: engine.clone(),
                    wrapper: wrapper.clone(),
                    receipt_hash: hash_of(&pt),
                    engine_hash: hash_of(&engine),
                    wrapper_hash: hash_of(&wrapper),
                    maturity,
                    max_implied_rate: CAP,
                    min_order: UNIT,
                },
            ),
        );
        e.set_auths(&[]);

        h.pool = venue.clone();
        let mut params = h.params(1);
        // Long enough for the maturities below.
        params.agent_expires_at = params.approval_deadline + 90 * DAY;
        params.expires_at = params.approval_deadline + 100 * DAY;
        params.pools = vec![
            &e,
            PoolRule {
                wasm_hash: h.wasm_hash(&venue),
                pool: venue.clone(),
                max_exposure_bps: 9_000,
            },
        ];
        h.activate(&params);
        h.deposit(&h.members[0], 600 * UNIT);
        h.deposit(&h.members[1], 400 * UNIT);
        let root = h.open_root();
        W {
            h,
            factory,
            engine,
            wrapper,
            pt,
            yt,
            maturity,
            venue,
            root,
            seller,
            buyer,
            salt: Default::default(),
            pt_unit: 10i128.pow(pt_decimals - 7),
        }
    }

    fn e(&self) -> &Env {
        &self.h.env
    }
    fn v(&self) -> SpectraVenueClient<'_> {
        SpectraVenueClient::new(self.e(), &self.venue)
    }
    fn token(&self, t: &Address, who: &Address) -> i128 {
        TokenClient::new(self.e(), t).balance(who)
    }
    fn pt_of(&self, who: &Address) -> i128 {
        self.token(&self.pt, who)
    }

    fn order(&self, t: OrderType, maker: &Address, amount: i128, rate: i128) -> Order {
        self.salt.set(self.salt.get() + 1);
        Order {
            salt: self.salt.get(),
            expiry: self.maturity,
            order_type: t,
            pt: self.pt.clone(),
            maker: maker.clone(),
            receiver: maker.clone(),
            making_amount: amount,
            implied_rate: rate,
            maker_token_type: MakerTokenType::Ibt,
            fail_safe_rate: 0,
        }
    }
    fn register(&self, o: &Order) {
        self.e().mock_all_auths();
        run(
            self.e(),
            &self.engine,
            "register_order",
            (o.clone(),).into_val(self.e()),
        );
        self.e().set_auths(&[]);
    }
    /// Developer-controlled offer of `pt` atoms at `rate`, registered and listed.
    fn offer_pt(&self, pt: i128, rate: i128) -> Order {
        let o = self.order(OrderType::PtForIbt, &self.seller, pt, rate);
        self.register(&o);
        self.v().post_order(&o);
        o
    }
    /// Another developer-controlled seller, holding `pt` atoms of the first one's PT.
    fn other_seller(&self, pt: i128) -> Address {
        let e = self.e().clone();
        let maker = Address::generate(&e);
        e.mock_all_auths();
        let t = TokenClient::new(&e, &self.pt);
        t.transfer(&self.seller, &maker, &pt);
        t.approve(
            &maker,
            &self.engine,
            &pt,
            &(e.ledger().sequence() + 2_000_000),
        );
        e.set_auths(&[]);
        maker
    }
    fn offer_from(&self, maker: &Address, pt: i128, rate: i128) -> Order {
        let o = self.order(OrderType::PtForIbt, maker, pt, rate);
        self.register(&o);
        self.v().post_order(&o);
        o
    }
    /// Developer-controlled bid of `shares` wrapper atoms for PT at `rate`.
    fn bid_pt(&self, shares: i128, rate: i128) -> Order {
        let o = self.order(OrderType::IbtForPt, &self.buyer, shares, rate);
        self.register(&o);
        self.v().post_order(&o);
        o
    }

    fn ticket(&self, act: u32, amount: i128) -> sync_common::Ticket {
        self.h.ticket(self.root, act, amount)
    }
    fn enter(&self, amount: i128) -> i128 {
        self.h.exec(&self.ticket(action::ENTER, amount))
    }
    fn held(&self) -> i128 {
        self.h.v().venue_position(&self.venue).map_or(0, |p| p.held)
    }
    fn advance_to(&self, t: u64) {
        let now = self.e().ledger().timestamp();
        self.h.advance(t - now);
    }

    /// The venue keeps nothing and the vault never sees a yield token.
    fn clean(&self) {
        let h = &self.h;
        for t in [&h.asset, &self.pt, &self.wrapper] {
            assert_eq!(self.token(t, &self.venue), 0, "venue holds {t:?}");
        }
        let yt: i128 = call(
            self.e(),
            &self.yt,
            "actual_balance_of",
            (h.vault.clone(),).into_val(self.e()),
        );
        assert_eq!(yt, 0, "vault holds YT");
        for t in [&h.asset, &self.pt] {
            assert_eq!(
                TokenClient::new(self.e(), t).allowance(&h.vault, &self.venue),
                0
            );
        }
        assert_eq!(self.pt_of(&h.vault), self.held());
    }
}

fn report(e: &Env, what: &str) {
    let r = e.cost_estimate().resources();
    println!(
        "RESOURCES {what}: instructions={} mem_bytes={} write_entries={}",
        r.instructions, r.mem_bytes, r.write_entries
    );
}

fn buy_then_hold_to_maturity(kind: Ibt) {
    let w = W::new(kind, 30 * DAY);
    let unit = w.pt_unit;
    w.offer_pt(500 * UNIT * unit, WAD * 8 / 100);
    let idle = w.h.val().idle;
    let seller_pt = w.pt_of(&w.seller);

    // P10-T02: PT purchase through the real limit-order engine.
    let effect = w.enter(100 * UNIT);
    report(w.e(), "vault execute(ENTER)");
    let got = w.held();
    let spent = idle - w.h.val().idle;
    assert_eq!(seller_pt - w.pt_of(&w.seller), got);
    assert_eq!(effect, w.v().value(&got));
    let pt_in_base = got / unit;
    println!("ENTER spent={spent} pt={got} value={effect}");
    assert!(spent <= 100 * UNIT && spent > 99 * UNIT, "spent {spent}");
    // 8% implied (less the 1% fee discount) over 30 days: a discount of about 0.63%.
    let gain = pt_in_base - spent;
    assert!(
        gain * 1000 > spent * 6 && gain * 1000 < spent * 7,
        "gain {gain}"
    );
    // Conservative: discounted at 10%, so not above the price paid, and within the deviation bound.
    assert!(
        effect <= spent && effect * 100 > spent * 99,
        "value {effect}"
    );
    w.clean();

    // The value does not move with what others offer or trade at.
    let before = w.v().value(&got);
    let second = w.other_seller(20 * UNIT * unit);
    w.offer_from(&second, 20 * UNIT * unit, WAD / 1000);
    assert_eq!(w.v().value(&got), before);

    // P10-T03 (LOCAL_CLOCK): past maturity the real PT redeem path pays through the wrapper.
    w.advance_to(w.maturity + 60);
    assert!(w.h.try_exec(&w.ticket(action::ENTER, UNIT)).is_err());
    let redeemable = PtClient::new(w.e(), &w.pt).preview_redeem(&got);
    assert_eq!(w.v().value(&got), redeemable);
    // Spectra's mock IBT has no `max_redeem`, which every Spectra wrapper has.
    if kind == Ibt::Blend {
        assert_eq!(w.v().max_exit(&got), got);
    }
    let idle = w.h.val().idle;
    let amount = w.v().value(&got);
    let received = w.h.exec(&w.ticket(action::EXIT, amount));
    report(w.e(), "vault execute(EXIT at maturity)");
    println!("MATURITY redeemed pt={got} base={received}");
    assert_eq!(w.h.val().idle, idle + received);
    assert_eq!(w.held(), 0);
    assert!(
        received >= redeemable - 2 && received <= redeemable + 2,
        "{received} vs {redeemable}"
    );
    assert!(received > spent, "fixed return {received} on {spent}");
    w.clean();
}

#[test]
fn p10_t02_t03_purchase_and_maturity_with_the_blend_wrapper() {
    buy_then_hold_to_maturity(Ibt::Blend);
}

/// PT with 18 decimals against a 7-decimal base asset.
#[test]
fn p10_t02_t03_purchase_and_maturity_with_18_decimal_pt() {
    buy_then_hold_to_maturity(Ibt::Mock18);
}

fn early_exit(kind: Ibt) {
    let w = W::new(kind, 30 * DAY);
    let unit = w.pt_unit;
    w.offer_pt(500 * UNIT * unit, WAD * 8 / 100);
    w.enter(100 * UNIT);
    w.advance_to(w.maturity - 20 * DAY);
    let held = w.held();
    let state = (w.h.val().idle, held);

    // P10-T04 failing safely: nobody bids.
    assert_eq!(w.v().max_exit(&held), 0);
    let amount = w.v().value(&held) / 2;
    assert_eq!(
        code(w.h.try_exec(&w.ticket(action::EXIT, amount))),
        Error::NoLiquidity as u32
    );
    assert_eq!((w.h.val().idle, w.held()), state);

    // A bid above the venue's rate ceiling (a lower price than it will accept) cannot be listed.
    let cheap = w.order(OrderType::IbtForPt, &w.buyer, 100 * UNIT, CAP + 1);
    w.register(&cheap);
    assert_eq!(code(w.v().try_post_order(&cheap)), Error::BadOrder as u32);

    // Wrapper atoms track base atoms in both markets.
    w.bid_pt(500 * UNIT, WAD * 9 / 100);
    // Minimum output not met: nothing changes.
    let mut t = w.ticket(action::EXIT, amount);
    t.min_effect = 2 * amount;
    assert!(w.h.try_exec(&t).is_err());
    assert_eq!((w.h.val().idle, w.held()), state);

    // Within bounds: half the position is sold into the bid.
    let mut t = w.ticket(action::EXIT, amount);
    t.min_effect = amount * 999 / 1000;
    let idle = w.h.val().idle;
    let received = w.h.exec(&t);
    report(w.e(), "vault execute(EXIT early)");
    let sold = held - w.held();
    println!("EARLY EXIT sold={sold} received={received}");
    assert_eq!(w.h.val().idle, idle + received);
    assert!(received >= t.min_effect, "{received} {}", t.min_effect);
    assert!(
        sold >= held * 49 / 100 && sold <= held * 51 / 100,
        "sold {sold} of {held}"
    );
    // Not below the floor price, below par.
    assert!(received >= w.v().value(&sold) && received < sold / unit);
    w.clean();
}

#[test]
fn p10_t04_early_exit_with_the_blend_wrapper() {
    early_exit(Ibt::Blend);
}

#[test]
fn p10_t04_early_exit_with_18_decimal_pt() {
    early_exit(Ibt::Mock18);
}

/// Bids smaller than the position: only what they absorb is sold; a member can unwind without an agent.
#[test]
fn p10_t04_partial_exit_and_member_unwind() {
    let w = W::new(Ibt::Blend, 30 * DAY);
    w.offer_pt(500 * UNIT, WAD * 8 / 100);
    w.enter(400 * UNIT);
    let held = w.held();
    w.bid_pt(30 * UNIT, WAD * 9 / 100);
    let can = w.v().max_exit(&held);
    assert!(can > 0 && can < 50 * UNIT, "{can}");
    let member = w.h.members[0].clone();
    let id = w.h.request(&member, 600 * UNIT);
    let other = w.h.members[1].clone();
    let id2 = w.h.request(&other, 400 * UNIT);
    w.h.redeem(id2);
    let idle = w.h.val().idle;
    let received = w.h.try_unwind(&member, id, &w.venue).unwrap().unwrap();
    assert_eq!(w.h.val().idle, idle + received);
    assert!(held - w.held() <= can && received > 0);
    w.clean();
}

/// P10-T06: yield token, other maturities, other assets, unlisted venues and unfit orders.
#[test]
fn p10_t06_yield_token_and_unapproved_markets_are_refused() {
    let w = W::new(Ibt::Blend, 30 * DAY);
    let e = w.e().clone();
    let usdc = w.h.asset.clone();
    let c = w.v().params();
    let setup = Setup {
        registry: c.registry,
        engine: c.engine,
        wrapper: c.wrapper,
        receipt_hash: c.receipt_hash,
        engine_hash: c.engine_hash,
        wrapper_hash: c.wrapper_hash,
        maturity: c.maturity,
        max_implied_rate: c.max_implied_rate,
        min_order: c.min_order,
    };
    let build = |base: &Address, receipt: &Address, s: Setup| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            e.register(
                SpectraVenue,
                (w.h.vault.clone(), base.clone(), receipt.clone(), s),
            )
        }))
    };
    // Control: the approved market constructs.
    assert!(build(&usdc, &w.pt, setup.clone()).is_ok());
    // The constructor's own refusal, by code: a panic for any other reason does not count.
    let refused_with = |r: std::thread::Result<Address>, want: Error| {
        let payload = r.expect_err("the constructor accepted it");
        let text = payload
            .downcast_ref::<std::string::String>()
            .cloned()
            .or_else(|| payload.downcast_ref::<&str>().map(|s| (*s).into()))
            .unwrap_or_default();
        // Every contract error the host logged for this attempt is the expected one.
        let codes: std::vec::Vec<&str> = text
            .split("Error(Contract, #")
            .skip(1)
            .filter_map(|rest| rest.split(')').next())
            .collect();
        assert!(
            !codes.is_empty() && codes.iter().all(|c| *c == std::format!("{}", want as u32)),
            "expected {want:?}, got: {text}"
        );
        println!("CONSTRUCTOR_REFUSAL code={}", want as u32);
    };
    // The yield token as receipt.
    let mut s = setup.clone();
    s.receipt_hash = hash_of(&w.yt);
    refused_with(build(&usdc, &w.yt, s), Error::UnapprovedMarket);
    // Another maturity than the approved one.
    e.mock_all_auths();
    let admin: Address = Address::generate(&e);
    let other_pt: Address = call(
        &e,
        &w.factory,
        "deploy_pt",
        (admin, w.wrapper.clone(), 60 * DAY).into_val(&e),
    );
    e.set_auths(&[]);
    let mut s = setup.clone();
    s.receipt_hash = hash_of(&other_pt);
    refused_with(build(&usdc, &other_pt, s), Error::UnapprovedMarket);
    // Another base asset.
    refused_with(
        build(&w.h.other_asset, &w.pt, setup.clone()),
        Error::UnapprovedMarket,
    );
    // An unexpected wrapper code hash.
    let mut s = setup.clone();
    s.wrapper_hash = BytesN::from_array(&e, &[5; 32]);
    refused_with(build(&usdc, &w.pt, s), Error::CodeMismatch);
    // A venue the mandate does not name (same code, same market).
    let unlisted = build(&usdc, &w.pt, setup.clone()).unwrap();
    w.offer_pt(100 * UNIT, WAD / 20);
    let mut t = w.ticket(action::ENTER, 10 * UNIT);
    t.pool = unlisted;
    // The authority's PoolNotAllowed.
    let got = code(w.h.try_exec(&t));
    println!("UNLISTED_VENUE_REFUSAL code={got}");
    assert_eq!(got, 220);

    // Orders for the other maturity, or for the yield token, cannot be listed.
    let mut o = w.order(OrderType::PtForIbt, &w.seller, 10 * UNIT, WAD / 20);
    o.pt = other_pt;
    assert_eq!(code(w.v().try_post_order(&o)), Error::BadOrder as u32);
    for t in [OrderType::YtForIbt, OrderType::IbtForYt] {
        let o = w.order(t, &w.seller, 10 * UNIT, WAD / 20);
        assert_eq!(code(w.v().try_post_order(&o)), Error::BadOrder as u32);
    }
    // An unregistered order is not listed.
    let o = w.order(OrderType::PtForIbt, &w.seller, 10 * UNIT, WAD / 20);
    assert_eq!(
        code(w.v().try_post_order(&o)),
        Error::OrderNotFillable as u32
    );
    // The approved venue still works after all of that.
    w.enter(10 * UNIT);
    w.clean();
}

/// Listing rules, dead orders, donations and partial fills.
#[test]
fn listings_donations_and_partial_entry() {
    let w = W::new(Ibt::Blend, 30 * DAY);
    assert_eq!(
        code(w.h.try_exec(&w.ticket(action::ENTER, 10 * UNIT))),
        Error::NoLiquidity as u32
    );
    let second = w.other_seller(10 * UNIT);
    let third = w.other_seller(10 * UNIT);
    let large = w.offer_from(&second, 10 * UNIT, WAD * 2 / 100);
    w.offer_pt(10 * UNIT, WAD * 5 / 100);
    // Full: a worse rate is refused, a better one replaces the worst.
    let low = w.order(OrderType::PtForIbt, &third, 10 * UNIT, WAD / 100);
    w.register(&low);
    assert_eq!(code(w.v().try_post_order(&low)), Error::BookFull as u32);
    let best = w.offer_from(&third, 10 * UNIT, WAD * 9 / 100);
    // It takes the price place; the order displaced there is not twice the size of the first.
    assert_eq!(w.v().orders().0, vec![w.e(), best.clone(), large.clone()]);

    // A cancelled order is skipped and its slot reused.
    w.e().mock_all_auths();
    run(w.e(), &w.engine, "cancel_order", (best,).into_val(w.e()));
    StellarAssetClient::new(w.e(), &w.h.asset).mint(&w.venue, &7);
    TokenClient::new(w.e(), &w.pt).transfer(&w.seller, &w.venue, &3);
    w.e().set_auths(&[]);
    w.v().post_order(&low);
    assert_eq!(w.v().orders().0, vec![w.e(), large, low]);

    // A large ENTER is filled only up to the listed size; the rest stays as cash.
    let idle = w.h.val().idle;
    let nav = w.h.val().nav;
    w.enter(300 * UNIT);
    assert_eq!(w.held(), 20 * UNIT);
    let spent = idle - w.h.val().idle;
    assert!(spent < 20 * UNIT && spent > 19 * UNIT, "{spent}");
    assert!(nav - w.h.val().nav < UNIT / 5);
    // Unsolicited tokens were neither used nor forwarded.
    assert_eq!(w.token(&w.h.asset, &w.venue), 7);
    assert_eq!(w.pt_of(&w.venue), 3);
}

/// An expired PT still exits with the mandate paused and no agent: a member unwinds.
#[test]
fn p10_t03_expired_pt_exits_without_an_agent() {
    let w = W::new(Ibt::Blend, DAY);
    w.offer_pt(500 * UNIT, WAD * 8 / 100);
    w.enter(100 * UNIT);
    let held = w.held();
    w.h.pause(&w.h.members[2]);
    w.advance_to(w.maturity + 5 * DAY);
    let first = w.h.members[0].clone();
    let id = w.h.request(&first, 600 * UNIT);
    let second = w.h.members[1].clone();
    let id2 = w.h.request(&second, 400 * UNIT);
    w.h.redeem(id);
    let received = w.h.try_unwind(&second, id2, &w.venue).unwrap().unwrap();
    assert!(
        received > 99 * UNIT && w.held() == 0,
        "{received} of {held}"
    );
    assert!(w.h.redeem(id2) > 399 * UNIT);
    w.clean();
}

/// The venue's `value` is a discount below par, so a member who buys shares at it and could collect par
/// would gain the discount. The vault's mint margin (`oracle_max_dev_bps`, 5%) covers a 30-day term.
#[test]
fn value_trails_par_by_less_than_the_mint_margin_and_a_deposit_cannot_collect_it() {
    let w = W::new(Ibt::Blend, 30 * DAY);
    w.offer_pt(500 * UNIT, WAD * 8 / 100);
    w.enter(400 * UNIT);
    let held = w.held();
    let value = w.v().value(&held);
    let par = PtClient::new(w.e(), &w.pt).preview_redeem(&held);
    assert!(value < par, "{value} {par}");
    assert!(par - value <= value * 500 / 10_000, "{value} {par}");

    let val = w.h.val();
    let amount = 500 * UNIT;
    let member = w.h.members[2].clone();
    let shares = w.h.deposit(&member, amount);
    assert!(shares < amount * val.total_shares / val.nav);

    let receipts = vec![
        w.e(),
        ReceiptAmount {
            receipt: w.pt.clone(),
            amount: 0,
        },
    ];
    let none: Vec<Address> = Vec::new(w.e());
    w.h.auth(
        &member,
        &w.h.vault,
        "redeem_in_kind",
        (
            member.clone(),
            shares,
            0i128,
            receipts.clone(),
            none.clone(),
        )
            .into_val(w.e()),
    );
    let out =
        w.h.v()
            .redeem_in_kind(&member, &shares, &0, &receipts, &none);
    let pt = out.receipts.get_unchecked(0).amount;
    assert_eq!(w.pt_of(&member), pt);
    let at_par = PtClient::new(w.e(), &w.pt).preview_redeem(&pt);
    assert!(out.base + at_par <= amount, "{} {at_par}", out.base);

    // What the vault kept really pays at least its `value` (LOCAL_CLOCK past maturity).
    w.advance_to(w.maturity + 60);
    let left = w.held();
    let expected = w.v().value(&left);
    assert_eq!(w.v().max_exit(&left), left);
    let received = w.h.exec(&w.ticket(action::EXIT, expected));
    assert!(received + 2 >= expected, "{received} {expected}");
}

// ---- listing rules and unfillable orders ----

/// Holds `shares` wrapper atoms, taken from the buyer, with an engine allowance for them.
fn bidder(w: &W, shares: i128) -> Address {
    let e = w.e().clone();
    let a = Address::generate(&e);
    e.mock_all_auths();
    let t = TokenClient::new(&e, &w.wrapper);
    t.transfer(&w.buyer, &a, &shares);
    t.approve(&a, &w.engine, &shares, &(e.ledger().sequence() + 2_000_000));
    e.set_auths(&[]);
    a
}

fn bid(w: &W, maker: &Address, shares: i128, rate: i128) -> Order {
    let o = w.order(OrderType::IbtForPt, maker, shares, rate);
    w.register(&o);
    o
}

fn bought(duration: u64) -> (W, i128) {
    let w = W::new(Ibt::Blend, duration);
    w.offer_pt(500 * UNIT, WAD * 8 / 100);
    w.enter(400 * UNIT);
    let held = w.held();
    (w, held)
}

fn makers(w: &W) -> std::vec::Vec<Address> {
    w.v().orders().1.iter().map(|o| o.maker).collect()
}

#[test]
fn listing_one_per_maker_so_a_balance_is_not_counted_twice() {
    let (w, held) = bought(30 * DAY);
    let a = bidder(&w, 5 * UNIT);
    w.v().post_order(&bid(&w, &a, 5 * UNIT, WAD / 100));
    let again = bid(&w, &a, 5 * UNIT, WAD / 100);
    assert_eq!(code(w.v().try_post_order(&again)), Error::BadOrder as u32);
    let can = w.v().max_exit(&held);
    assert!(can > 4 * UNIT && can < 6 * UNIT, "{can}");
    w.h.exec(&w.ticket(action::EXIT, w.v().value(&held)));
    assert!(w.held() < held);
    // A spent order no longer holds its maker's place.
    let b = bidder(&w, 5 * UNIT);
    let fresh = bid(&w, &a, 5 * UNIT, WAD / 100);
    w.e().mock_all_auths();
    let t = TokenClient::new(w.e(), &w.wrapper);
    t.transfer(&b, &a, &(5 * UNIT));
    t.approve(
        &a,
        &w.engine,
        &(5 * UNIT),
        &(w.e().ledger().sequence() + 1_000),
    );
    w.e().set_auths(&[]);
    w.v().post_order(&fresh);
    assert_eq!(makers(&w), std::vec![a]);
}

/// The reviewer's case: two minimum orders at a better price cannot keep a large honest bid out.
#[test]
fn listing_r_s2_minimum_size_orders_cannot_keep_honest_bids_out() {
    let (w, held) = bought(30 * DAY);
    for _ in 0..2 {
        let a = bidder(&w, UNIT);
        w.v().post_order(&bid(&w, &a, UNIT, 1));
    }
    let honest = bid(&w, &w.buyer, 1_000 * UNIT, WAD * 9 / 100);
    w.v().post_order(&honest);
    assert_eq!(w.v().max_exit(&held), held);
    w.h.exec(&w.ticket(action::EXIT, w.v().value(&held)));
    // Asking for the whole value takes all but rounding.
    assert!(w.held() < held / 1_000_000, "{}", w.held());
}

#[test]
fn listing_a_large_order_keeps_its_place_against_small_better_prices() {
    // The large order is posted first (it holds the price place) or second (the size place).
    for large_first in [true, false] {
        let (w, _) = bought(30 * DAY);
        let large = bidder(&w, 100 * UNIT);
        let large_bid = bid(&w, &large, 100 * UNIT, WAD * 9 / 100);
        let small = bidder(&w, UNIT);
        let small_bid = bid(&w, &small, UNIT, WAD * 5 / 100);
        if large_first {
            w.v().post_order(&large_bid);
            w.v().post_order(&small_bid);
        } else {
            w.v().post_order(&small_bid);
            w.v().post_order(&large_bid);
        }
        assert_eq!(makers(&w), std::vec![small.clone(), large.clone()]);
        for rate in [WAD / 100, 1] {
            let better = bidder(&w, UNIT);
            w.v().post_order(&bid(&w, &better, UNIT, rate));
            assert_eq!(makers(&w), std::vec![better, large.clone()]);
        }
        // The price place needs a strictly better price.
        let equal = bidder(&w, UNIT);
        let o = bid(&w, &equal, UNIT, 1);
        assert_eq!(code(w.v().try_post_order(&o)), Error::BookFull as u32);
        // Less than twice as large takes nothing at a worse price.
        let near = bidder(&w, 200 * UNIT - 1);
        let o = bid(&w, &near, 200 * UNIT - 1, WAD * 9 / 100);
        assert_eq!(code(w.v().try_post_order(&o)), Error::BookFull as u32);
        let double = bidder(&w, 200 * UNIT);
        w.v()
            .post_order(&bid(&w, &double, 200 * UNIT, WAD * 9 / 100));
        assert_eq!(makers(&w)[1], double);
    }
}

#[test]
fn listing_a_dead_order_frees_its_place_and_small_ones_are_refused() {
    let (w, _) = bought(30 * DAY);
    let rate = WAD * 5 / 100;
    let price = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &price, UNIT, WAD / 100));
    let large = bidder(&w, 100 * UNIT);
    w.v().post_order(&bid(&w, &large, 100 * UNIT, rate));
    // Below `min_order`, at any price.
    let dust = bidder(&w, UNIT - 1);
    let o = bid(&w, &dust, UNIT - 1, 1);
    assert_eq!(
        code(w.v().try_post_order(&o)),
        Error::OrderNotFillable as u32
    );
    let drop_funds = |who: &Address| {
        w.e().mock_all_auths();
        let t = TokenClient::new(w.e(), &w.wrapper);
        t.transfer(who, &w.buyer, &t.balance(who));
        w.e().set_auths(&[]);
    };
    // The size place, then the price place: each is free for a worse and smaller order.
    drop_funds(&large);
    let next = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &next, UNIT, rate));
    assert_eq!(makers(&w), std::vec![price.clone(), next.clone()]);
    drop_funds(&price);
    let last = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &last, UNIT, rate + 1));
    assert_eq!(makers(&w), std::vec![next, last]);
}

/// When the size place falls free the other listed order moves into it, so a newcomer that is not twice as
/// large cannot put it in the place a better price takes.
#[test]
fn listing_the_order_left_behind_takes_the_size_place() {
    let (w, _) = bought(30 * DAY);
    let large = bidder(&w, 100 * UNIT);
    w.v()
        .post_order(&bid(&w, &large, 100 * UNIT, WAD * 8 / 100));
    let left = bidder(&w, 10 * UNIT);
    w.v().post_order(&bid(&w, &left, 10 * UNIT, WAD * 5 / 100));
    w.e().mock_all_auths();
    let t = TokenClient::new(w.e(), &w.wrapper);
    t.transfer(&large, &w.buyer, &t.balance(&large));
    w.e().set_auths(&[]);
    let small = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &small, UNIT, WAD * 9 / 100));
    let better = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &better, UNIT, WAD / 100));
    assert_eq!(makers(&w), std::vec![better, left]);
}

/// The size place changes hands on size alone: a better price does not take it, and a lone order holds it.
#[test]
fn listing_the_size_place_needs_twice_the_size_at_any_price() {
    let (w, _) = bought(30 * DAY);
    let held = bidder(&w, 10 * UNIT);
    w.v().post_order(&bid(&w, &held, 10 * UNIT, WAD * 8 / 100));
    // Larger and better priced, but not twice as large: the price place.
    let larger = bidder(&w, 15 * UNIT);
    w.v()
        .post_order(&bid(&w, &larger, 15 * UNIT, WAD * 5 / 100));
    let small = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &small, UNIT, WAD / 100));
    assert_eq!(makers(&w), std::vec![small, held.clone()]);
    // Twice as large takes it; the order leaving it has the worse price and goes.
    let double = bidder(&w, 20 * UNIT);
    w.v()
        .post_order(&bid(&w, &double, 20 * UNIT, WAD * 9 / 100));
    assert_eq!(makers(&w)[1], double);
    let huge = bidder(&w, 40 * UNIT);
    let first = makers(&w)[0].clone();
    w.v().post_order(&bid(&w, &huge, 40 * UNIT, WAD * 10 / 100));
    assert_eq!(makers(&w), std::vec![first, huge]);
}

/// A limit that remains: a better price and more than half an honest order's size keep that order out while
/// both stay funded.
#[test]
fn listing_known_limit_half_the_size_and_a_better_price_keep_an_order_out() {
    let (w, held) = bought(30 * DAY);
    let first = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &first, UNIT, 1));
    let second = bidder(&w, 51 * UNIT);
    w.v().post_order(&bid(&w, &second, 51 * UNIT, 1));
    let honest = bid(&w, &w.buyer, 100 * UNIT, WAD * 9 / 100);
    assert_eq!(code(w.v().try_post_order(&honest)), Error::BookFull as u32);
    assert!(w.v().max_exit(&held) < 60 * UNIT);
    w.h.exec(&w.ticket(action::EXIT, w.v().value(&held)));
    w.v().post_order(&honest);
    assert!(w.v().max_exit(&w.held()) > 90 * UNIT);
}

/// Takes back everything a developer-controlled maker put up: the allowance and the wrapper shares.
fn withdraw(w: &W, who: &Address) {
    w.e().mock_all_auths();
    let t = TokenClient::new(w.e(), &w.wrapper);
    t.approve(who, &w.engine, &0, &0);
    t.transfer(who, &w.buyer, &t.balance(who));
    w.e().set_auths(&[]);
}

fn replace(w: &W, signer: &Address, o: &Order) -> bool {
    w.e().mock_auths(&[MockAuth {
        address: signer,
        invoke: &MockAuthInvoke {
            contract: &w.venue,
            fn_name: "replace_order",
            args: (o.clone(),).into_val(w.e()),
            sub_invokes: &[],
        },
    }]);
    let done = matches!(w.v().try_replace_order(o), Ok(Ok(())));
    w.e().set_auths(&[]);
    done
}

/// Funding is not locked, so listing costs an attacker nothing lasting: an order twice as large and a tiny
/// one at a better price evict an honest order, and both take their funds back. Until the honest order is
/// posted again a cash exit and unwind here find no liquidity. Dead orders hold no place.
#[test]
fn listing_known_limit_eviction_costs_nothing_and_reposting_restores_the_exit() {
    let (w, held) = bought(30 * DAY);
    let honest = bid(&w, &w.buyer, 500 * UNIT, WAD * 9 / 100);
    w.v().post_order(&honest);
    assert_eq!(w.v().max_exit(&held), held);

    let spare = w.token(&w.wrapper, &w.buyer);
    let big = bidder(&w, 1_000 * UNIT);
    let small = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &big, 1_000 * UNIT, CAP));
    w.v().post_order(&bid(&w, &small, UNIT, 1));
    withdraw(&w, &big);
    withdraw(&w, &small);
    assert_eq!(w.token(&w.wrapper, &w.buyer), spare);

    assert_eq!(makers(&w), std::vec![small, big]);
    assert_eq!(w.v().max_exit(&held), 0);
    assert_eq!(
        code(w.h.try_exec(&w.ticket(action::EXIT, w.v().value(&held)))),
        Error::NoLiquidity as u32
    );
    assert_eq!(w.held(), held);

    w.v().post_order(&honest);
    assert_eq!(makers(&w), std::vec![w.buyer.clone()]);
    w.h.exec(&w.ticket(action::EXIT, w.v().value(&held)));
    assert!(w.held() < held / 1_000_000, "{}", w.held());
}

/// A dead order is passed over by a trade, and the next post takes its place.
#[test]
fn listing_an_order_found_unfunded_at_a_trade_frees_its_place() {
    let (w, held) = bought(30 * DAY);
    let gone = bidder(&w, 500 * UNIT);
    w.v().post_order(&bid(&w, &gone, 500 * UNIT, WAD * 5 / 100));
    let live = bidder(&w, 100 * UNIT);
    w.v().post_order(&bid(&w, &live, 100 * UNIT, WAD * 9 / 100));
    withdraw(&w, &gone);
    w.h.exec(&w.ticket(action::EXIT, w.v().value(&held) / 10));
    assert!(w.held() < held);
    let next = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &next, UNIT, WAD * 9 / 100));
    assert_eq!(makers(&w), std::vec![next, live]);
}

/// Anyone can list a maker's order, so the maker can put another in its place.
#[test]
fn listing_only_the_maker_replaces_its_own_listing() {
    let (w, _) = bought(30 * DAY);
    let maker = bidder(&w, 500 * UNIT);
    let small = bid(&w, &maker, UNIT, WAD * 9 / 100);
    let large = bid(&w, &maker, 500 * UNIT, WAD * 9 / 100);
    w.v().post_order(&small); // anyone may call this
    assert_eq!(code(w.v().try_post_order(&large)), Error::BadOrder as u32);
    assert!(!replace(&w, &w.seller, &large));
    assert!(w.v().try_replace_order(&large).is_err());
    assert_eq!(w.v().orders().1, vec![w.e(), small.clone()]);
    assert!(replace(&w, &maker, &large));
    assert_eq!(w.v().orders().1, vec![w.e(), large]);
    // The size place stays the maker's, whatever the new size.
    let other = bidder(&w, 100 * UNIT);
    let other_bid = bid(&w, &other, 100 * UNIT, WAD * 5 / 100);
    w.v().post_order(&other_bid);
    assert!(replace(&w, &maker, &small));
    assert_eq!(w.v().orders().1, vec![w.e(), other_bid, small]);
}

/// From the price place the new order is placed as a new one would be, and there is always room for it.
#[test]
fn listing_a_replacement_from_the_price_place_competes_for_size() {
    let (w, _) = bought(30 * DAY);
    let holder = bidder(&w, 100 * UNIT);
    let holder_bid = bid(&w, &holder, 100 * UNIT, WAD * 5 / 100);
    w.v().post_order(&holder_bid);
    let maker = bidder(&w, 200 * UNIT);
    w.v().post_order(&bid(&w, &maker, UNIT, WAD / 100));
    // Not twice as large: the price place, even at a worse price than the order it replaces.
    let near = bid(&w, &maker, 150 * UNIT, WAD * 9 / 100);
    assert!(replace(&w, &maker, &near));
    assert_eq!(w.v().orders().1, vec![w.e(), holder_bid, near]);
    // Twice as large: the size place, and the holder moves to the price place.
    let double = bid(&w, &maker, 200 * UNIT, WAD * 9 / 100);
    assert!(replace(&w, &maker, &double));
    assert_eq!(makers(&w), std::vec![holder, maker]);
    let small = bidder(&w, UNIT);
    w.v().post_order(&bid(&w, &small, UNIT, 1));
    assert_eq!(w.v().orders().1.get_unchecked(1), double);
}

/// TEST-ONLY engine double. The real engine gives no way to make one listed order fail after the venue has
/// found it funded, so this one refuses a chosen maker. It trades `max_taking` for `making_amount` and
/// prices nothing.
mod picky {
    use soroban_sdk::{
        contract, contractimpl, symbol_short, token::TokenClient, Address, BytesN, Env, Vec,
    };
    use sync_venue_spectra::external::{FillOrderParams, Order, OrderStatus, OrderType};

    #[contract]
    pub struct PickyEngine;

    #[contractimpl]
    impl PickyEngine {
        pub fn __constructor(env: Env, registry: Address, ibt: Address, refused: Address) {
            env.storage()
                .instance()
                .set(&symbol_short!("cfg"), &(registry, ibt, refused));
        }
        pub fn get_registry(env: Env) -> Address {
            Self::cfg(&env).0
        }
        pub fn get_fee_rate(_env: Env) -> i128 {
            0
        }
        pub fn hash_order(env: Env, order: Order) -> BytesN<32> {
            let mut id = [0u8; 32];
            id[..8].copy_from_slice(&order.salt.to_be_bytes());
            BytesN::from_array(&env, &id)
        }
        pub fn order_status_raw(_env: Env, _id: BytesN<32>) -> Option<OrderStatus> {
            Some(OrderStatus {
                remaining: i128::MAX,
                filled_amount: 0,
            })
        }
        pub fn fill_orders(
            env: Env,
            caller: Address,
            _receiver: Address,
            params: Vec<FillOrderParams>,
            input: Address,
            _amount: i128,
        ) {
            caller.require_auth();
            let (_, ibt, refused) = Self::cfg(&env);
            let me = env.current_contract_address();
            for p in params.iter() {
                let o = p.order;
                assert!(o.maker != refused, "refused");
                let making = match o.order_type {
                    OrderType::PtForIbt => o.pt.clone(),
                    _ => ibt.clone(),
                };
                let paid = TokenClient::new(&env, &input);
                paid.transfer(&caller, &me, &p.max_taking);
                paid.transfer(&me, &o.maker, &p.max_taking);
                TokenClient::new(&env, &making).transfer_from(
                    &me,
                    &o.maker,
                    &caller,
                    &p.making_amount,
                );
            }
        }
    }

    impl PickyEngine {
        fn cfg(env: &Env) -> (Address, Address, Address) {
            env.storage().instance().get(&symbol_short!("cfg")).unwrap()
        }
    }
}

/// A venue on the real market with the engine double, refusing `refused`. The vault is a plain address.
fn picky_venue(w: &W, refused: &Address) -> (Address, Address, Address) {
    let e = w.e().clone();
    let c = w.v().params();
    let engine = e.register(picky::PickyEngine, (&c.registry, &c.wrapper, refused));
    let vault = Address::generate(&e);
    let venue = e.register(
        SpectraVenue,
        (
            vault.clone(),
            w.h.asset.clone(),
            w.pt.clone(),
            Setup {
                registry: c.registry,
                engine: engine.clone(),
                wrapper: c.wrapper,
                receipt_hash: c.receipt_hash,
                engine_hash: hash_of(&engine),
                wrapper_hash: c.wrapper_hash,
                maturity: c.maturity,
                max_implied_rate: c.max_implied_rate,
                min_order: c.min_order,
            },
        ),
    );
    e.mock_all_auths();
    StellarAssetClient::new(&e, &w.h.asset).mint(&vault, &(1_000 * UNIT));
    (venue, engine, vault)
}

#[test]
fn an_order_the_engine_refuses_is_passed_over() {
    let w = W::new(Ibt::Blend, 30 * DAY);
    let e = w.e().clone();
    let bad = Address::generate(&e);
    let (venue, engine, vault) = picky_venue(&w, &bad);
    let v = SpectraVenueClient::new(&e, &venue);
    let live = e.ledger().sequence() + 1_000;
    let pt = TokenClient::new(&e, &w.pt);
    let shares = TokenClient::new(&e, &w.wrapper);
    // Both sides, the refused maker first in each.
    let good = w.other_seller(30 * UNIT);
    e.mock_all_auths();
    pt.transfer(&w.seller, &bad, &(100 * UNIT));
    shares.transfer(&w.buyer, &bad, &(100 * UNIT));
    pt.approve(&bad, &engine, &(100 * UNIT), &live);
    // The double has no order sizes: what a maker holds is what it can be asked for.
    pt.approve(&good, &engine, &(30 * UNIT), &live);
    for maker in [&bad, &w.buyer] {
        shares.approve(maker, &engine, &(500 * UNIT), &live);
    }
    v.post_order(&w.order(OrderType::PtForIbt, &bad, 30 * UNIT, WAD * 9 / 100));
    v.post_order(&w.order(OrderType::PtForIbt, &good, 30 * UNIT, WAD * 8 / 100));
    v.post_order(&w.order(OrderType::IbtForPt, &bad, 30 * UNIT, WAD / 100));
    v.post_order(&w.order(OrderType::IbtForPt, &w.buyer, 500 * UNIT, WAD * 9 / 100));

    let base = TokenClient::new(&e, &w.h.asset);
    let before = base.balance(&vault);
    // Wraps for both orders; only the second fills, and the rest comes back as base.
    let bought = v.enter(&(60 * UNIT));
    assert_eq!(bought, 30 * UNIT);
    assert_eq!(pt.balance(&vault), bought);
    assert!(before - base.balance(&vault) < 31 * UNIT);
    assert_eq!(shares.balance(&vault), 0);

    let before = base.balance(&vault);
    pt.approve(&vault, &venue, &bought, &live);
    let received = v.exit(&bought);
    assert!(received > 0 && base.balance(&vault) == before + received);
    assert_eq!(pt.balance(&vault), 0);
    assert_eq!(shares.balance(&bad), 100 * UNIT);
    for t in [&w.h.asset, &w.pt, &w.wrapper] {
        assert_eq!(w.token(t, &venue), 0);
    }
}
