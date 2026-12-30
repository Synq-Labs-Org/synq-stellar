//! LOCAL_UPSTREAM: the real mandate, authority and vault against the real Blend v2 WASM (hashes equal to
//! testnet) and the real SAC, in the local host. Prices come from Blend's testnet price-mock WASM, so they
//! are fixtures. Fixture setup follows docs/preflight/spikes/blend (adapted from blend-contract-sdk
//! ab850bc src/testutils.rs, MIT). Fetch the WASM first: tests/wasm/fetch-wasm.sh, then
//! `cargo test -p sync-tests --features upstream --test upstream_blend`.
//!
//! The Sync contracts are registered from this workspace's source. With `SYNC_WASM_DIR` set to a directory
//! holding the built `sync_*.wasm` files, mandate, authority and vault run from that WASM instead.

// Upstream fixture amounts are written as units_7decimals.
#![allow(clippy::inconsistent_digit_grouping, clippy::too_many_arguments)]

use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, vec, Address, Symbol, Vec};
use sync_common::action;
use sync_group_vault::blend::{PoolClient, Request, Reserve};
use sync_tests::*;

mod adversarial_debt;
mod upstream_cases;
mod upstream_fixes;
mod upstream_serve;

mod upstream_pools;
use upstream_pools::*;

struct Blend {
    /// Every pool deployed; the first two are `pool` and `pool2`.
    pools: std::vec::Vec<Address>,
    pool: Address,
    /// A second, identical pool from the same factory.
    pool2: Address,
    xlm: Address,
    oracle: Address,
    /// Third-party borrower of `near_full_pool`.
    borrower: Option<Address>,
}

/// `H` without an active mandate, optionally running the built Sync WASM (see the module comment).
fn world(opts: Opts) -> H {
    let h = H::with(Opts {
        activate: false,
        ..opts
    });
    let Ok(dir) = std::env::var("SYNC_WASM_DIR") else {
        return h;
    };
    let wasm = |name: &str| std::fs::read(format!("{dir}/{name}.wasm")).unwrap();
    let e = &h.env;
    let mut founders = Vec::new(e);
    for m in &h.members {
        founders.push_back(m.clone());
    }
    e.register_at(
        &h.mandate,
        wasm("sync_mandate").as_slice(),
        (
            h.group_id.clone(),
            h.vault.clone(),
            h.authority.clone(),
            h.asset.clone(),
            founders,
        ),
    );
    e.register_at(
        &h.authority,
        wasm("sync_authority").as_slice(),
        (h.mandate.clone(), h.vault.clone()),
    );
    e.register_at(
        &h.vault,
        wasm("sync_group_vault").as_slice(),
        (
            h.mandate.clone(),
            h.authority.clone(),
            h.asset.clone(),
            QUOTE_AGE,
            MIN_FIRST,
        ),
    );
    assert!(matches!(
        h.vault.executable(),
        Some(soroban_sdk::Executable::Wasm(_))
    ));
    h
}

/// A live Blend pool with the vault's asset (standing in for USDC) and a second reserve as collateral.
fn blend(h: &H) -> Blend {
    blend_n(h, 2)
}

fn blend_n(h: &H, count: u32) -> Blend {
    let e = &h.env;
    e.mock_all_auths();
    let usdc = h.asset.clone();
    let admin = Address::generate(e);
    let xlm = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let (pools, oracle_id) = deploy_pools(e, &admin, &usdc, &xlm, count);
    let (pool, pool2) = (pools[0].clone(), pools[1].clone());
    e.set_auths(&[]);
    Blend {
        pools,
        pool,
        pool2,
        xlm,
        oracle: oracle_id,
        borrower: None,
    }
}

/// Vault with `supply` plain and `collateral` collateral units in a pool borrowed to about 95%.
fn near_full_pool(supply: i128, collateral: i128) -> (H, Blend, u64) {
    let mut h = world(Opts {
        min_liquid_bps: 0,
        max_exposure_bps: 10_000,
        ..Opts::default()
    });
    let mut b = blend(&h);
    h.pool = b.pool.clone();
    h.activate(&h.params(1));
    h.deposit(&h.members[0], 600 * UNIT);
    h.deposit(&h.members[1], 400 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, supply));
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, collateral));

    let borrower = Address::generate(&h.env);
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &b.xlm).mint(&borrower, &(10_000 * UNIT));
    PoolClient::new(&h.env, &b.pool).submit(
        &borrower,
        &borrower,
        &borrower,
        &vec![
            &h.env,
            Request {
                request_type: 2,
                address: b.xlm.clone(),
                amount: 10_000 * UNIT,
            },
            Request {
                request_type: 4,
                address: h.asset.clone(),
                amount: (supply + collateral) * 949 / 1000,
            },
        ],
    );
    h.env.set_auths(&[]);
    // Let interest accrue so the rates are not round numbers.
    h.advance(3 * 86_400 + 1_234);
    b.borrower = Some(borrower);
    (h, b, root)
}

/// Withdrawal bound derived from the pool's rules, independently of the vault's code: the largest total
/// that, burned as the given requests, keeps `ceil7(owed / supplied) < 1e7`.
fn bound(r: &Reserve, supply_value: i128) -> (i128, i128) {
    const S7: i128 = 10_000_000;
    const S12: i128 = 1_000_000_000_000;
    let ceil = |a: i128, b: i128| (a + b - 1) / b;
    let owed = ceil(r.data.d_supply * r.data.d_rate, S12);
    let kept_b = ceil(ceil(owed * S7, S7 - 1) * S12, r.data.b_rate);
    let mut free_b = r.data.b_supply - kept_b;
    let from_supply = (free_b * r.data.b_rate / S12).min(supply_value);
    free_b -= ceil(from_supply * S12, r.data.b_rate);
    let from_collateral = if from_supply == supply_value {
        free_b * r.data.b_rate / S12
    } else {
        0
    };
    (from_supply, from_collateral)
}

fn partial_exit_at_the_bound(supply: i128, collateral: i128) {
    let (h, b, _) = near_full_pool(supply, collateral);
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    let client = PoolClient::new(&h.env, &b.pool);
    let reserve = client.get_reserve(&h.asset);
    assert!(reserve.data.b_rate > 1_000_000_000_000);
    let held = h.v().position(&b.pool);
    let (from_supply, from_collateral) = bound(&reserve, held.supply);
    let max = from_supply + from_collateral;
    let lack = 600 * UNIT * h.val().nav / h.val().total_shares - h.val().idle;
    assert!(
        max > UNIT && max < lack,
        "liquidity must be the binding limit"
    );

    // The pool rejects one atom more than the bound (error 1207, InvalidUtilRate).
    let request = |request_type, amount| Request {
        request_type,
        address: h.asset.clone(),
        amount,
    };
    let over = if from_collateral == 0 {
        vec![&h.env, request(1, from_supply + 1)]
    } else {
        vec![
            &h.env,
            request(1, from_supply),
            request(3, from_collateral + 1),
        ]
    };
    h.env.mock_all_auths();
    assert_eq!(
        code(client.try_submit(&h.vault, &h.vault, &h.vault, &over)),
        1207
    );
    h.env.set_auths(&[]);

    let idle = h.val().idle;
    let received = h.try_unwind(&m, id, &b.pool).unwrap().unwrap();
    assert_eq!(received, max);
    assert_eq!(h.val().idle, idle + max);
}

#[test]
fn upstream_partial_exit_at_the_utilisation_bound_supply_only() {
    partial_exit_at_the_bound(500 * UNIT, 300 * UNIT);
}

#[test]
fn upstream_partial_exit_at_the_utilisation_bound_supply_and_collateral() {
    partial_exit_at_the_bound(10 * UNIT, 790 * UNIT);
}

#[test]
fn upstream_supply_withdraw_and_full_exit() {
    let mut h = world(Opts::default());
    let b = blend(&h);
    h.pool = b.pool.clone();
    h.activate(&h.params(1));
    h.deposit(&h.members[0], 100 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 50 * UNIT));
    assert_eq!(h.val().nav, 100 * UNIT);
    assert_eq!(h.token().allowance(&h.vault, &b.pool), 0);
    let id = h.request(&h.members[0], 100 * UNIT);
    h.try_unwind(&h.members[0], id, &b.pool).unwrap().unwrap();
    assert_eq!(h.redeem(id), 100 * UNIT);
}

#[test]
fn upstream_borrow_health_floor_uses_pool_reserves_and_oracle() {
    let mut h = world(Opts {
        members: 1,
        debt_asset_is_base: Some(true),
        ..Opts::default()
    });
    let b = blend(&h);
    h.pool = b.pool.clone();
    h.activate(&h.params(1));
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    // Factors 0.9: health = 0.81 * collateral / debt, so the 1.5 floor allows just under 270.
    assert_eq!(
        code(h.try_exec(&h.ticket(root, action::BORROW, 271 * UNIT))),
        337
    );
    h.exec(&h.ticket(root, action::BORROW, 269 * UNIT));
    assert_eq!(h.val().nav, 1_000 * UNIT);
    h.exec(&h.ticket(root, action::REPAY, 300 * UNIT));
    assert_eq!((h.val().debt, h.val().nav), (0, 1_000 * UNIT));
    assert_eq!(h.token().allowance(&h.vault, &b.pool), 0);
}
