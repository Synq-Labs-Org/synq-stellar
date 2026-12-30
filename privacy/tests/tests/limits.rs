//! Pay-in limits, the pause, and what neither may ever stop.
use private_tests::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal,
};

#[test]
fn pay_ins_stay_within_their_caps() {
    let mut w = World::new();
    let cap = 100 * UNIT as i128;
    w.pool = World::deploy(&w.e, &w.tokens, &w.pauser, cap, 3 * cap);
    let ann = Wallet::new(1);
    let from = w.somebody();
    w.mint(XLM, &from, 1000 * UNIT as i128);
    let oc = be(&w.e, ann.oc(1));
    let s = sealed(&w.e, 1);
    refused(w.client().try_pay_in(&from, &1, &(100 * UNIT + 1), &oc, &s), Error::OverPayInCap);
    let a = w.fund(&ann, XLM, 100 * UNIT, 11);
    let b = w.fund(&ann, XLM, 100 * UNIT, 12);
    w.fund(&ann, XLM, 100 * UNIT, 13);
    refused(w.client().try_pay_in(&from, &1, &1, &oc, &s), Error::OverTotalCap);
    // The other asset has its own total.
    w.fund(&ann, USD, 100 * UNIT, 14);
    // At the cap, money still moves and leaves.
    let call = w.spend(&ann, XLM, [Some(w.fresh(a)), None], [(100 * UNIT, ann.oc(20)), (0, ann.oc(21))], 0, w.side(0, None));
    w.send(&call);
    let x = w.exit(&ann, XLM, &b, &w.somebody());
    w.try_exit(&x).unwrap().unwrap();
    // Leaving makes room again.
    w.fund(&ann, XLM, 100 * UNIT, 15);
}

#[test]
fn a_pay_in_of_nothing_or_of_an_unknown_asset_is_refused() {
    let w = World::new();
    let from = w.somebody();
    let oc = be(&w.e, f(1));
    let s = sealed(&w.e, 1);
    refused(w.client().try_pay_in(&from, &1, &0, &oc, &s), Error::ZeroAmount);
    for asset in [0, 3, u32::MAX] {
        refused(w.client().try_pay_in(&from, &asset, &5, &oc, &s), Error::UnknownAsset);
        assert!(w.client().try_total(&asset).is_err());
    }
    for v in too_big(&w.e) {
        refused(w.client().try_pay_in(&from, &1, &5, &v, &s), Error::NotBelowField);
    }
}

#[test]
fn a_pay_in_needs_the_payers_own_approval() {
    let mut w = World::new();
    let ann = Wallet::new(1);
    let from = w.somebody();
    w.mint(XLM, &from, 100);
    let e = w.e.clone();
    let oc = be(&e, ann.oc(1));
    let s = sealed(&e, 1);
    e.set_auths(&[]);
    assert!(w.client().try_pay_in(&from, &1, &100, &oc, &s).is_err(), "nobody approved");
    // Somebody else's approval of the very same call is no use.
    let other = w.somebody();
    e.mock_auths(&[MockAuth {
        address: &other,
        invoke: &MockAuthInvoke {
            contract: &w.pool,
            fn_name: "pay_in",
            args: (from.clone(), 1u32, 100u64, oc.clone(), s.clone()).into_val(&e),
            sub_invokes: &[],
        },
    }]);
    assert!(w.client().try_pay_in(&from, &1, &100, &oc, &s).is_err(), "somebody else approved");
    e.mock_auths(&[MockAuth {
        address: &from,
        invoke: &MockAuthInvoke {
            contract: &w.pool,
            fn_name: "pay_in",
            args: (from.clone(), 1u32, 100u64, oc.clone(), s.clone()).into_val(&e),
            sub_invokes: &[MockAuthInvoke {
                contract: &w.tokens[0],
                fn_name: "transfer",
                args: (from.clone(), w.pool.clone(), 100i128).into_val(&e),
                sub_invokes: &[],
            }],
        },
    }]);
    w.client().pay_in(&from, &1, &100, &oc, &s);
    w.leaves.push(private_circuit::wallet::leaf(XLM, 100, ann.oc(1)));
}

#[test]
fn the_pause_stops_pay_ins_and_nothing_else() {
    let mut o = one();
    let maker = Wallet::new(3);
    let dollars = o.w.fund(&maker, USD, 500 * UNIT, 41);
    o.w.client().set_pay_ins_paused(&true);
    assert!(o.w.client().config().pay_ins_paused);
    let from = o.w.somebody();
    o.w.mint(XLM, &from, 100);
    let oc = be(&o.w.e, f(1));
    refused(o.w.client().try_pay_in(&from, &1, &100, &oc, &sealed(&o.w.e, 1)), Error::PayInsPaused);
    // Swap, transact and the open exit all carry on.
    use private_circuit::wallet::leaf;
    let mut side = o.w.side(0, None);
    side.require_leaf = Some(be(&o.w.e, leaf(USD, 25 * UNIT, o.ann.oc(51))));
    let first = o.w.spend(&o.ann, XLM, [Some(o.w.fresh(o.note)), None], [(100 * UNIT, maker.oc(52)), (0, o.ann.oc(53))], 0, side);
    let mut side = o.w.side(0, None);
    side.require_leaf = Some(be(&o.w.e, leaf(XLM, 100 * UNIT, maker.oc(52))));
    let second = o.w.spend(&maker, USD, [Some(o.w.fresh(dollars)), None], [(25 * UNIT, o.ann.oc(51)), (475 * UNIT, maker.oc(54))], 0, side);
    let at = o.w.client().swap(&first, &second) as u64;
    o.w.follow(&[&first, &second]);
    let got = o.w.made(at, 100 * UNIT, 52);
    let call = o.w.spend(&maker, XLM, [Some(got), None], [(60 * UNIT, maker.oc(1)), (0, maker.oc(2))], 40 * UNIT, o.w.side(0, Some(o.w.somebody())));
    let at = o.w.send(&call) as u64;
    let left = o.w.made(at, 60 * UNIT, 1);
    let x = o.w.exit(&maker, XLM, &left, &o.w.somebody());
    o.w.try_exit(&x).unwrap().unwrap();
    o.w.client().set_pay_ins_paused(&false);
    o.w.fund(&o.ann, XLM, UNIT, 60);
}

#[test]
fn only_the_pauser_pauses() {
    let w = World::new();
    let e = &w.e;
    e.set_auths(&[]);
    assert!(w.client().try_set_pay_ins_paused(&true).is_err(), "nobody approved");
    let stranger = w.somebody();
    e.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke { contract: &w.pool, fn_name: "set_pay_ins_paused", args: (true,).into_val(e), sub_invokes: &[] },
    }]);
    assert!(w.client().try_set_pay_ins_paused(&true).is_err(), "a stranger");
    assert!(!w.client().config().pay_ins_paused);
    e.mock_auths(&[MockAuth {
        address: &w.pauser,
        invoke: &MockAuthInvoke { contract: &w.pool, fn_name: "set_pay_ins_paused", args: (true,).into_val(e), sub_invokes: &[] },
    }]);
    w.client().set_pay_ins_paused(&true);
    assert!(w.client().config().pay_ins_paused);
}

/// A token that keeps one unit of every transfer for itself.
#[contract]
pub struct Skimming;

#[contractimpl]
impl Skimming {
    pub fn __constructor(e: Env, real: Address) {
        e.storage().instance().set(&0u32, &real);
    }
    pub fn balance(e: Env, of: Address) -> i128 {
        TokenClient::new(&e, &e.storage().instance().get(&0u32).unwrap()).balance(&of)
    }
    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let real = StellarAssetClient::new(&e, &e.storage().instance().get(&0u32).unwrap());
        real.mint(&to, &(amount - 1));
    }
}

#[test]
fn a_token_that_delivers_less_than_asked_is_refused() {
    let w = World::new();
    let e = &w.e;
    let real = e.register_stellar_asset_contract_v2(Address::generate(e)).address();
    let skimming = e.register(Skimming, (real.clone(),));
    StellarAssetClient::new(e, &real).set_admin(&skimming);
    let pool = World::deploy(e, &[skimming], &w.pauser, MAX_PAY_IN, MAX_TOTAL);
    e.mock_all_auths_allowing_non_root_auth();
    let client = PoolClient::new(e, &pool);
    let from = w.somebody();
    refused(client.try_pay_in(&from, &1, &1000, &be(e, f(1)), &sealed(e, 1)), Error::ShortDelivery);
    assert_eq!(client.total(&1), 0);
    assert_eq!(client.count(), 0);
}

/// The pool is set up once and cannot be set up badly.
#[test]
fn a_bad_setup_is_refused() {
    let w = World::new();
    let e = &w.e;
    use soroban_sdk::Vec;
    let vk = verifying_key(e, test_only_seeded_key());
    let two = Vec::from_array(e, [w.tokens[0].clone(), w.tokens[1].clone()]);
    let twice = Vec::from_array(e, [w.tokens[0].clone(), w.tokens[0].clone()]);
    let ok = Vec::from_array(e, [1i128, 1]);
    let short = Vec::from_array(e, [1i128]);
    let negative = Vec::from_array(e, [1i128, -1]);
    let mut few = vk.clone();
    few.ic.pop_back();
    let code = pool_wasm();
    for (name, args) in [
        ("short key", (few, two.clone(), ok.clone(), ok.clone(), w.pauser.clone())),
        ("same token twice", (vk.clone(), twice, ok.clone(), ok.clone(), w.pauser.clone())),
        ("no tokens", (vk.clone(), Vec::new(e), Vec::new(e), Vec::new(e), w.pauser.clone())),
        ("caps missing", (vk.clone(), two.clone(), short, ok.clone(), w.pauser.clone())),
        ("negative cap", (vk, two, ok, negative, w.pauser.clone())),
    ] {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| e.register(code.as_slice(), args)));
        assert!(r.is_err(), "{name} accepted");
    }
}
