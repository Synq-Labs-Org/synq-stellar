//! `redeem_in_kind`. LOCAL_UNIT: `FixtureVenue`, `FixturePool` and `HostileToken` are doubles.

use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, IssuerFlags},
    token::{StellarAssetClient, TokenClient},
    vec, Address, ConversionError, Env, IntoVal, InvokeError, Symbol, Val, Vec,
};
use sync_common::{action, PoolRule};
use sync_deposit_receiver::{DepositReceiver, DepositReceiverClient};
use sync_group_vault::in_kind::{InKind, ReceiptAmount};
use sync_tests::venue_fixture::*;
use sync_tests::*;

const HONEST: u32 = 0;
const TRANSFER_PANICS: u32 = 1;
const BALANCE_PANICS: u32 = 2;
const REENTERS_CAUGHT: u32 = 3;
const REENTERS: u32 = 4;
/// Delivers one atom less than it takes.
const SKIMS: u32 = 5;
/// Tries to move the vault's base asset while it is being called.
const DRAINS: u32 = 6;

#[contracttype]
enum TokenKey {
    Balance(Address),
    Mode,
    Vault,
    Base,
    Refused,
}

/// A receipt token that misbehaves on request.
#[contract]
struct HostileToken;

#[contractimpl]
impl HostileToken {
    pub fn __constructor(env: Env, vault: Address, base: Address) {
        env.storage().instance().set(&TokenKey::Vault, &vault);
        env.storage().instance().set(&TokenKey::Base, &base);
    }
    pub fn set_mode(env: Env, mode: u32) {
        env.storage().instance().set(&TokenKey::Mode, &mode);
    }
    pub fn refused(env: Env) -> bool {
        env.storage().instance().has(&TokenKey::Refused)
    }
    pub fn mint(env: Env, to: Address, amount: i128) {
        add(&env, &to, amount);
    }
    pub fn balance(env: Env, id: Address) -> i128 {
        assert!(mode(&env) != BALANCE_PANICS, "no balance");
        env.storage()
            .persistent()
            .get(&TokenKey::Balance(id))
            .unwrap_or(0)
    }
    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        let mode = mode(&env);
        assert!(mode != TRANSFER_PANICS, "no transfer");
        from.require_auth();
        let vault: Address = env.storage().instance().get(&TokenKey::Vault).unwrap();
        if mode == REENTERS || mode == REENTERS_CAUGHT {
            let f = Symbol::new(&env, "valuation");
            let none: Vec<Val> = vec![&env];
            if mode == REENTERS {
                env.invoke_contract::<Val>(&vault, &f, none);
            } else if env
                .try_invoke_contract::<Val, InvokeError>(&vault, &f, none)
                .is_err()
            {
                env.storage().instance().set(&TokenKey::Refused, &true);
            }
        }
        if mode == DRAINS {
            let base: Address = env.storage().instance().get(&TokenKey::Base).unwrap();
            TokenClient::new(&env, &base).transfer(&vault, env.current_contract_address(), &1);
        }
        add(&env, &from, -amount);
        add(&env, &to, amount - i128::from(mode == SKIMS));
    }
}

fn mode(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&TokenKey::Mode)
        .unwrap_or(HONEST)
}

fn add(env: &Env, id: &Address, d: i128) {
    let key = TokenKey::Balance(id.clone());
    let v: i128 = env.storage().persistent().get(&key).unwrap_or(0) + d;
    assert!(v >= 0);
    env.storage().persistent().set(&key, &v);
}

struct V {
    h: H,
    venues: [Address; 2],
    root: u64,
}

/// Two venues and two pools. A deposits 600, B 400.
fn funded(opts: Opts) -> V {
    let h = H::with(Opts {
        activate: false,
        ..opts
    });
    let venues = [
        deploy(&h.env, &h.vault, &h.asset),
        deploy(&h.env, &h.vault, &h.asset),
    ];
    let mut all = [
        venues[0].clone(),
        venues[1].clone(),
        h.pool.clone(),
        h.pool2.clone(),
    ];
    all.sort();
    let mut p = h.params(1);
    let mut rules = Vec::new(&h.env);
    for pool in all {
        rules.push_back(PoolRule {
            wasm_hash: h.wasm_hash(&pool),
            pool,
            max_exposure_bps: 9_000,
        });
    }
    p.pools = rules;
    h.activate(&p);
    h.deposit(&h.members[0], 600 * UNIT);
    h.deposit(&h.members[1], 400 * UNIT);
    let root = h.open_root();
    V { h, venues, root }
}

/// 100 idle, 300 supplied, 200 collateral, 300 and 100 in the venues.
fn invested() -> V {
    let v = funded(Opts::default());
    v.exec(action::SUPPLY, &v.h.pool, 300 * UNIT);
    v.exec(action::SUPPLY_COLLATERAL, &v.h.pool, 200 * UNIT);
    v.exec(action::ENTER, &v.venues[0], 300 * UNIT);
    v.exec(action::ENTER, &v.venues[1], 100 * UNIT);
    v
}

impl V {
    fn exec(&self, act: u32, pool: &Address, amount: i128) {
        let mut t = self.h.ticket(self.root, act, amount);
        t.pool = pool.clone();
        self.h.exec(&t);
    }
    fn venue(&self, i: usize) -> FixtureVenueClient<'_> {
        FixtureVenueClient::new(&self.h.env, &self.venues[i])
    }
    fn receipt(&self, i: usize) -> Address {
        let p = self.h.v().venue_position(&self.venues[i]);
        p.map_or_else(|| self.venue(i).receipt(), |p| p.receipt)
    }
    fn token(&self, i: usize) -> TokenClient<'_> {
        TokenClient::new(&self.h.env, &self.receipt(i))
    }
    fn held(&self, i: usize) -> i128 {
        let p = self.h.v().venue_position(&self.venues[i]);
        p.map_or(0, |p| p.held)
    }
    fn wants(&self, amounts: &[(usize, i128)]) -> Vec<ReceiptAmount> {
        let mut out = Vec::new(&self.h.env);
        for (i, amount) in amounts {
            out.push_back(ReceiptAmount {
                receipt: self.receipt(*i),
                amount: *amount,
            });
        }
        out
    }
    fn try_leave(
        &self,
        member: &Address,
        shares: i128,
        min_base: i128,
        receipts: &Vec<ReceiptAmount>,
        forfeit: &Vec<Address>,
    ) -> Result<Result<InKind, ConversionError>, Result<soroban_sdk::Error, InvokeError>> {
        self.h.auth(
            member,
            &self.h.vault,
            "redeem_in_kind",
            (
                member.clone(),
                shares,
                min_base,
                receipts.clone(),
                forfeit.clone(),
            )
                .into_val(&self.h.env),
        );
        self.h
            .v()
            .try_redeem_in_kind(member, &shares, &min_base, receipts, forfeit)
    }
    /// Leaves with every receipt and no minimum.
    fn leave(&self, who: usize, shares: i128) -> InKind {
        let m = self.h.members[who].clone();
        let all = self.wants(&[(0, 0), (1, 0)]);
        self.try_leave(&m, shares, 0, &all, &vec![&self.h.env])
            .unwrap()
            .unwrap()
    }
    fn none(&self) -> Vec<Address> {
        vec![&self.h.env]
    }
    /// Everything the vault has and owes to its members.
    fn assets(&self) -> [i128; 6] {
        let h = &self.h;
        let a = h.v().position(&h.pool);
        let idle = h.balance(&h.vault);
        [
            idle,
            a.supply,
            a.collateral,
            self.held(0),
            self.held(1),
            h.v().shares(&h.members[0]) + h.v().shares(&h.members[1]),
        ]
    }
}

fn failed<T, C>(r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>) -> bool {
    !matches!(r, Ok(Ok(_)))
}

#[test]
fn in_kind_pays_a_pro_rata_slice_of_everything() {
    let v = invested();
    let h = &v.h;
    let out = v.leave(1, 400 * UNIT);
    assert_eq!(out.base, 40 * UNIT + 120 * UNIT + 80 * UNIT);
    assert_eq!(out.receipts, v.wants(&[(0, 120 * UNIT), (1, 40 * UNIT)]));
    let b = &h.members[1];
    assert_eq!(h.balance(b), 1_000_000 * UNIT - 400 * UNIT + out.base);
    assert_eq!(
        (v.token(0).balance(b), v.token(1).balance(b)),
        (120 * UNIT, 40 * UNIT)
    );
    assert_eq!(
        v.assets(),
        [
            60 * UNIT,
            180 * UNIT,
            120 * UNIT,
            180 * UNIT,
            60 * UNIT,
            600 * UNIT
        ]
    );
    assert_eq!(h.v().shares(b), 0);
    assert_eq!(h.val().nav, 600 * UNIT);
    assert_eq!(h.token().allowance(&h.vault, &h.pool), 0);
}

#[test]
fn in_kind_calls_no_venue_and_needs_no_mandate_agent_or_price() {
    for stop in 0..4 {
        let v = invested();
        let h = &v.h;
        match stop {
            0 => h.pause(&h.members[2]),
            1 => h.revoke(&h.members[2]),
            2 => h.advance(2_000_000),
            _ => {}
        }
        let all = v.wants(&[(0, 0), (1, 0)]);
        for i in 0..2 {
            let mut b = Behaviour::honest();
            b.dead = true;
            v.venue(i).set_behaviour(&b);
        }
        assert!(failed(h.v().try_valuation()));
        let out = v
            .try_leave(&h.members[1], 400 * UNIT, 0, &all, &v.none())
            .unwrap()
            .unwrap();
        assert_eq!(out.base, 240 * UNIT);
        assert_eq!(out.receipts.get_unchecked(0).amount, 120 * UNIT);
    }
}

#[test]
fn in_kind_needs_the_members_own_signature() {
    let v = invested();
    let h = &v.h;
    let (a, b) = (h.members[0].clone(), h.members[1].clone());
    let all = v.wants(&[(0, 0), (1, 0)]);
    h.auth(
        &a,
        &h.vault,
        "redeem_in_kind",
        (b.clone(), 400 * UNIT, 0i128, all.clone(), v.none()).into_val(&h.env),
    );
    assert_auth_failure(
        h.v()
            .try_redeem_in_kind(&b, &(400 * UNIT), &0, &all, &v.none()),
    );
}

#[test]
fn in_kind_minima_and_the_exact_receipt_list() {
    let v = invested();
    let h = &v.h;
    let b = h.members[1].clone();
    let before = v.assets();
    let try_with = |min_base: i128, receipts: &[(usize, i128)], forfeit: &[usize]| {
        let mut give_up = v.none();
        for i in forfeit {
            give_up.push_back(v.receipt(*i));
        }
        code(v.try_leave(&b, 400 * UNIT, min_base, &v.wants(receipts), &give_up))
    };
    assert_eq!(try_with(240 * UNIT + 1, &[(0, 0), (1, 0)], &[]), 324);
    assert_eq!(try_with(0, &[(0, 120 * UNIT + 1), (1, 0)], &[]), 324);
    assert_eq!(try_with(0, &[(0, 0), (1, 40 * UNIT + 1)], &[]), 324);
    // Missing, repeated, both taken and given up, and a token the vault does not hold.
    assert_eq!(try_with(0, &[(0, 0)], &[]), 354);
    assert_eq!(try_with(0, &[(0, 0), (0, 0)], &[]), 354);
    assert_eq!(try_with(0, &[(0, 0), (1, 0)], &[1]), 354);
    assert_eq!(try_with(0, &[(0, 0)], &[0]), 354);
    let mut extra = v.wants(&[(0, 0)]);
    extra.push_back(ReceiptAmount {
        receipt: h.other_asset.clone(),
        amount: 0,
    });
    assert_eq!(code(v.try_leave(&b, 400 * UNIT, 0, &extra, &v.none())), 354);
    let mut extra = v.wants(&[(0, 0), (1, 0)]);
    extra.push_back(ReceiptAmount {
        receipt: h.other_asset.clone(),
        amount: 0,
    });
    assert_eq!(code(v.try_leave(&b, 400 * UNIT, 0, &extra, &v.none())), 354);
    assert_eq!(v.assets(), before);
    // In any order, at exactly what is due.
    let exact = v.wants(&[(1, 40 * UNIT), (0, 120 * UNIT)]);
    v.try_leave(&b, 400 * UNIT, 240 * UNIT, &exact, &v.none())
        .unwrap()
        .unwrap();
}

#[test]
fn in_kind_a_receipt_given_up_stays_with_the_others() {
    let v = invested();
    let h = &v.h;
    let b = h.members[1].clone();
    let give_up = vec![&h.env, v.receipt(1)];
    let out = v
        .try_leave(&b, 400 * UNIT, 0, &v.wants(&[(0, 0)]), &give_up)
        .unwrap()
        .unwrap();
    assert_eq!(out.receipts, v.wants(&[(0, 120 * UNIT)]));
    assert_eq!((v.held(1), v.token(1).balance(&b)), (100 * UNIT, 0));
    assert_eq!(h.val().nav, 640 * UNIT);
}

#[test]
fn in_kind_leaves_locked_shares_and_other_requests_alone() {
    let v = invested();
    let h = &v.h;
    let (a, b) = (h.members[0].clone(), h.members[1].clone());
    let mine = h.request(&b, 100 * UNIT);
    let theirs = h.request(&a, 60 * UNIT);
    let all = v.wants(&[(0, 0), (1, 0)]);
    let try_shares = |n: i128| code(v.try_leave(&b, n, 0, &all, &v.none()));
    assert_eq!(try_shares(300 * UNIT + 1), 321);
    assert_eq!(try_shares(0), 311);
    assert_eq!(try_shares(-1), 311);
    v.leave(1, 300 * UNIT);
    assert_eq!(
        (h.v().shares(&b), h.v().locked(&b)),
        (100 * UNIT, 100 * UNIT)
    );
    assert_eq!(h.redeem(theirs), 60 * UNIT);
    // B's own request is still there and still payable.
    assert_eq!(h.v().request(&mine).unwrap().shares, 100 * UNIT);
    h.try_unwind(&b, mine, &v.venues[0]).unwrap().unwrap();
    assert_eq!(h.redeem(mine), 100 * UNIT);
}

#[test]
fn in_kind_rounds_against_the_member_who_leaves() {
    let v = invested();
    let h = &v.h;
    h.move_rate(&h.pool, 137);
    h.donate(&h.outsider, &h.vault, 7);
    let mut shares = 1_000 * UNIT;
    let mut before = [v.held(0), v.held(1)];
    let mut pool = h.v().position(&h.pool);
    let mut idle = h.val().idle;
    let all = v.wants(&[(0, 0), (1, 0)]);
    for (who, n) in [
        (1usize, 7i128),
        (0, 333_333_333),
        (1, 1_234_567_891),
        (0, 1),
    ] {
        let m = h.members[who].clone();
        let r = v.try_leave(&m, n, 0, &all, &v.none());
        let out = match r {
            Ok(Ok(out)) => out,
            r => {
                // Too few shares to be owed a single atom of anything.
                assert_eq!(code(r), 326);
                continue;
            }
        };
        let left = shares - n;
        // Per remaining share nothing went down.
        let kept = |now: i128, was: i128| now * shares >= was * left;
        let p = h.v().position(&h.pool);
        assert!(kept(v.held(0), before[0]) && kept(v.held(1), before[1]));
        assert!(kept(h.val().idle, idle));
        assert!(kept(p.supply + 1, pool.supply) && kept(p.collateral + 1, pool.collateral));
        // And the leaver got no more than the share.
        assert!(out.base * shares <= (idle + pool.supply + pool.collateral) * n);
        for (i, r) in out.receipts.iter().enumerate() {
            assert!(r.amount * shares <= before[i] * n);
        }
        shares = left;
        before = [v.held(0), v.held(1)];
        pool = p;
        idle = h.val().idle;
    }
}

#[test]
fn in_kind_ignores_donations_and_shares_a_clawback() {
    let v = invested();
    let h = &v.h;
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &v.receipt(0)).mint(&h.vault, &(50 * UNIT));
    h.env.set_auths(&[]);
    h.donate(&h.outsider, &h.vault, 90 * UNIT);
    let out = v.leave(1, 100 * UNIT);
    assert_eq!(out.base, 60 * UNIT);
    assert_eq!(out.receipts.get_unchecked(0).amount, 30 * UNIT);
    // The issuer takes back most of the second receipt: what is left is shared, not raced for.
    h.env.mock_all_auths();
    TokenClient::new(&h.env, &v.receipt(1)).burn(&h.vault, &(45 * UNIT));
    h.env.set_auths(&[]);
    let out = v.leave(1, 300 * UNIT);
    assert_eq!(out.receipts.get_unchecked(1).amount, 15 * UNIT);
    assert_eq!(v.held(1), 30 * UNIT);
}

#[test]
fn in_kind_refused_while_the_vault_has_debt() {
    let h = H::with(Opts {
        members: 1,
        debt_asset_is_base: Some(true),
        ..Opts::default()
    });
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 100 * UNIT));
    let m = h.members[0].clone();
    let none_r: Vec<ReceiptAmount> = vec![&h.env];
    let none_a: Vec<Address> = vec![&h.env];
    let leave = || {
        h.auth(
            &m,
            &h.vault,
            "redeem_in_kind",
            (m.clone(), UNIT, 0i128, none_r.clone(), none_a.clone()).into_val(&h.env),
        );
        h.v().try_redeem_in_kind(&m, &UNIT, &0, &none_r, &none_a)
    };
    assert_eq!(code(leave()), 355);
    h.exec(&h.ticket(root, action::REPAY, 200 * UNIT));
    leave().unwrap().unwrap();
}

#[test]
fn in_kind_frozen_receipt_or_unable_member_fails_whole_and_can_be_left_out() {
    for frozen_vault in [true, false] {
        let v = funded(Opts::default());
        let h = &v.h;
        // A receipt whose issuer can freeze holders.
        let issued = h
            .env
            .register_stellar_asset_contract_v2(Address::generate(&h.env));
        issued.issuer().set_flag(IssuerFlags::RevocableFlag);
        v.venue(1).set_receipt(&issued.address());
        h.env.mock_all_auths();
        StellarAssetClient::new(&h.env, &issued.address()).set_admin(&v.venues[1]);
        h.env.set_auths(&[]);
        v.exec(action::ENTER, &v.venues[0], 300 * UNIT);
        v.exec(action::ENTER, &v.venues[1], 100 * UNIT);
        let b = h.members[1].clone();
        let who = if frozen_vault { &h.vault } else { &b };
        h.env.mock_all_auths();
        // The issuer freezes the vault, or the member cannot hold the asset.
        StellarAssetClient::new(&h.env, &v.receipt(1)).set_authorized(who, &false);
        h.env.set_auths(&[]);
        let before = (v.assets(), h.balance(&b));
        assert!(failed(v.try_leave(
            &b,
            400 * UNIT,
            0,
            &v.wants(&[(0, 0), (1, 0)]),
            &v.none()
        )));
        assert_eq!((v.assets(), h.balance(&b)), before);
        let give_up = vec![&h.env, v.receipt(1)];
        v.try_leave(&b, 400 * UNIT, 0, &v.wants(&[(0, 0)]), &give_up)
            .unwrap()
            .unwrap();
    }
}

#[test]
fn in_kind_a_hostile_receipt_cannot_trap_or_touch_the_rest() {
    let v = funded(Opts::default());
    let h = &v.h;
    let token = h
        .env
        .register(HostileToken, (h.vault.clone(), h.asset.clone()));
    let hostile = HostileTokenClient::new(&h.env, &token);
    v.venue(1).set_receipt(&token);
    v.exec(action::ENTER, &v.venues[0], 300 * UNIT);
    v.exec(action::ENTER, &v.venues[1], 100 * UNIT);
    let b = h.members[1].clone();
    let both = v.wants(&[(0, 0), (1, 0)]);
    let before = (v.held(0), v.held(1), h.balance(&h.vault));
    for mode in [TRANSFER_PANICS, BALANCE_PANICS, REENTERS, DRAINS] {
        hostile.set_mode(&mode);
        assert!(failed(v.try_leave(&b, 400 * UNIT, 0, &both, &v.none())));
        assert_eq!((v.held(0), v.held(1), h.balance(&h.vault)), before);
    }
    // A token that keeps part of the transfer fails the member's minimum.
    hostile.set_mode(&SKIMS);
    let exact = v.wants(&[(0, 120 * UNIT), (1, 40 * UNIT)]);
    assert_eq!(code(v.try_leave(&b, 400 * UNIT, 0, &exact, &v.none())), 324);
    hostile.set_mode(&REENTERS_CAUGHT);
    v.try_leave(&b, 100 * UNIT, 0, &both, &v.none())
        .unwrap()
        .unwrap();
    assert!(hostile.refused(), "the vault was re-entered");
    // Left out, the token is not called at all.
    hostile.set_mode(&BALANCE_PANICS);
    let give_up = vec![&h.env, token.clone()];
    let out = v
        .try_leave(&b, 300 * UNIT, 0, &v.wants(&[(0, 0)]), &give_up)
        .unwrap()
        .unwrap();
    assert_eq!(out.base, 180 * UNIT);
}

#[test]
fn in_kind_pool_that_cannot_pay_blocks_the_whole_call() {
    let v = invested();
    let h = &v.h;
    let b = h.members[1].clone();
    h.env.mock_all_auths();
    h.token().burn(&h.pool, &(450 * UNIT));
    h.env.set_auths(&[]);
    let before = v.assets();
    assert!(failed(v.try_leave(
        &b,
        400 * UNIT,
        0,
        &v.wants(&[(0, 0), (1, 0)]),
        &v.none()
    )));
    assert_eq!(v.assets(), before);
}

#[test]
fn in_kind_last_member_takes_everything() {
    let v = invested();
    let h = &v.h;
    // A rate below one with a remainder, where asking for the rounded-down value leaves b tokens behind.
    h.p()
        .set_rates(&h.asset, &500_000_000_300, &1_000_000_000_000);
    v.leave(1, 400 * UNIT);
    let out = v.leave(0, 600 * UNIT);
    assert_eq!(out.receipts, v.wants(&[(0, 180 * UNIT), (1, 60 * UNIT)]));
    assert!(h.v().position(&h.pool).empty);
    // The vault no longer lists a pool it holds nothing in.
    let listed: Vec<Address> = h.env.as_contract(&h.vault, || {
        let key = vec![&h.env, Symbol::new(&h.env, "Pools")];
        h.env.storage().persistent().get(&key).unwrap()
    });
    assert!(listed.is_empty());
    assert!(h.v().venue_position(&v.venues[0]).is_none());
    let val = h.val();
    assert_eq!((val.total_shares, val.nav, h.balance(&h.vault)), (0, 0, 0));
    assert_eq!(h.deposit(&h.members[0], 10 * UNIT), 10 * UNIT);
}

#[test]
fn in_kind_dust_that_would_pay_nothing_is_refused() {
    let v = invested();
    let h = &v.h;
    let all = v.wants(&[(0, 0), (1, 0)]);
    assert_eq!(code(v.try_leave(&h.members[0], 1, 0, &all, &v.none())), 326);
    assert_eq!(h.v().shares(&h.members[0]), 600 * UNIT);
}

// ---- cheap deposit, rich exit ----

/// 1,000 of the group, 900 of it in the first venue at price 1.
fn in_venue(opts: Opts) -> V {
    let v = funded(opts);
    v.exec(action::ENTER, &v.venues[0], 900 * UNIT);
    v
}

impl V {
    /// What the receipt really fetches from now on; the gain is backed by new base.
    fn price(&self, percent: i128) {
        self.venue(0).set_price(&(ONE * percent / 100));
        self.h.env.mock_all_auths();
        StellarAssetClient::new(&self.h.env, &self.h.asset)
            .mint(&self.venue(0).reserve(), &(10_000 * UNIT));
        self.h.env.set_auths(&[]);
    }
    /// Deposits and returns the shares, which the preview must have announced.
    fn put_in(&self, who: usize, amount: i128) -> i128 {
        let announced = self.h.v().preview_deposit(&amount);
        let shares = self.h.deposit(&self.h.members[who], amount);
        assert_eq!(shares, announced);
        shares
    }
    /// Leaves in kind with everything and returns what it is worth at `percent`.
    fn in_kind_worth(&self, who: usize, shares: i128, percent: i128) -> i128 {
        let m = self.h.members[who].clone();
        let out = self
            .try_leave(&m, shares, 0, &self.wants(&[(0, 0)]), &self.none())
            .unwrap()
            .unwrap();
        out.base + out.receipts.get_unchecked(0).amount * percent / 100
    }
    fn claim(&self, who: usize) -> i128 {
        let val = self.h.val();
        self.h.v().shares(&self.h.members[who]) * val.nav / val.total_shares
    }
}

/// `value` says 1.00 when the depositor buys; the receipt is really worth 1.05, the mandate's bound.
#[test]
fn mint_a_lag_within_the_bound_pays_neither_exit() {
    for in_kind in [true, false] {
        let v = in_venue(Opts::default());
        let shares = v.put_in(2, 1_000 * UNIT);
        v.price(105);
        let got = if in_kind {
            v.in_kind_worth(2, shares, 105)
        } else {
            let id = v.h.request(&v.h.members[2], shares);
            v.h.redeem(id)
        };
        assert!(got <= 1_000 * UNIT, "in kind {in_kind}: {got}");
        assert!(got > 999 * UNIT, "in kind {in_kind}: {got}");
    }
}

/// The documented limit: a lag beyond the bound still pays.
#[test]
fn mint_a_lag_beyond_the_bound_still_pays() {
    let v = in_venue(Opts::default());
    let shares = v.put_in(2, 1_000 * UNIT);
    v.price(120);
    let got = v.in_kind_worth(2, shares, 120);
    assert!(got > 1_060 * UNIT && got < 1_070 * UNIT, "{got}");
}

#[test]
fn mint_no_member_loses_from_a_deposit_and_the_depositor_pays_the_margin() {
    let v = in_venue(Opts::default());
    let before = [v.claim(0), v.claim(1)];
    let shares = v.put_in(2, 1_000 * UNIT);
    assert!(v.claim(0) >= before[0] && v.claim(1) >= before[1]);
    // 900 in the venue at 5% is 45 on a NAV of 1,000: the deposit is worth 1000 * 2000 / 2045 at once.
    let worth = v.claim(2);
    assert!(
        worth < 1_000 * UNIT * 2_000 / 2_044 && worth > 977 * UNIT,
        "{worth}"
    );
    // Leaving again takes the same from the depositor; nobody else pays for it.
    v.in_kind_worth(2, shares, 100);
    assert!(v.claim(0) >= before[0] && v.claim(1) >= before[1]);
}

#[test]
fn mint_margin_rounds_up_and_is_exactly_the_mandates_bound() {
    let v = funded(Opts::default());
    v.exec(action::ENTER, &v.venues[0], 800 * UNIT + 1);
    let val = v.h.val();
    let margin = ((800 * UNIT + 1) * 500 + 9_999) / 10_000;
    for amount in [1_000 * UNIT, 333 * UNIT + 7, 71_234_567] {
        assert_eq!(
            v.h.v().preview_deposit(&amount),
            amount * val.total_shares / (val.nav + margin)
        );
    }
}

#[test]
fn mint_is_unchanged_without_a_venue_position() {
    let v = funded(Opts::default());
    v.exec(action::SUPPLY, &v.h.pool, 800 * UNIT);
    v.h.move_rate(&v.h.pool, 137);
    let plain = |amount: i128| {
        let val = v.h.val();
        amount * val.total_shares / val.nav
    };
    let amount = 333 * UNIT + 7;
    assert_eq!(v.h.v().preview_deposit(&amount), plain(amount));
    // Nor once a venue position has been closed again.
    v.exec(action::ENTER, &v.venues[0], 50 * UNIT);
    assert!(v.h.v().preview_deposit(&amount) < plain(amount));
    v.exec(action::EXIT, &v.venues[0], 50 * UNIT);
    assert_eq!(v.h.v().preview_deposit(&amount), plain(amount));
}

/// A deposit that arrives through the CCTP receiver mints what a direct one does.
#[test]
fn mint_is_the_same_for_a_direct_and_a_finalized_deposit() {
    let amount = 1_000 * UNIT;
    let direct = in_venue(Opts::default()).put_in(2, amount);
    let v = in_venue(Opts::default());
    let h = &v.h;
    let address = Address::generate(&h.env);
    let intent = h.intent(&h.members[2], &address, amount);
    h.env.register_at(
        &address,
        DepositReceiver,
        (
            h.vault.clone(),
            h.asset.clone(),
            intent.id.clone(),
            h.members[2].clone(),
            Address::generate(&h.env),
        ),
    );
    h.register(&intent);
    h.donate(&h.outsider, &address, amount);
    let announced = h.v().preview_deposit(&amount);
    h.no_auth();
    DepositReceiverClient::new(&h.env, &address).finalize();
    assert_eq!((announced, h.v().shares(&h.members[2])), (direct, direct));
}

#[test]
fn mint_preview_fails_as_a_deposit_would() {
    let v = in_venue(Opts::default());
    assert_eq!(code(v.h.v().try_preview_deposit(&0)), 311);
    assert_eq!(code(v.h.v().try_preview_deposit(&-1)), 311);
    assert_eq!(code(v.h.v().try_preview_deposit(&(MIN_MINT / 2))), 312);
}

#[test]
fn in_kind_pool_that_pays_short_is_refused() {
    let v = invested();
    let h = &v.h;
    let before = v.assets();
    h.p().set_push_override(&1);
    let all = v.wants(&[(0, 0), (1, 0)]);
    assert_eq!(
        code(v.try_leave(&h.members[1], 400 * UNIT, 0, &all, &v.none())),
        314
    );
    assert_eq!(v.assets(), before);
}

#[test]
fn in_kind_leaves_other_members_earmarks_alone() {
    let v = invested();
    let h = &v.h;
    let a = h.members[0].clone();
    // A's unwind raises the 200 lacking and the buffer; that much is held for A.
    let id = h.request(&a, 300 * UNIT);
    h.try_unwind(&a, id, &v.venues[0]).unwrap().unwrap();
    let held = h.v().request(&id).unwrap().earmarked;
    assert_eq!(held, 2_003_000_000);
    let free = h.val().idle - held;
    let out = v.leave(1, 400 * UNIT);
    // 40% of the free cash and of the pool, none of A's.
    assert_eq!(out.base, free * 4 / 10 + 200 * UNIT);
    assert!(h.val().idle >= held);
}
