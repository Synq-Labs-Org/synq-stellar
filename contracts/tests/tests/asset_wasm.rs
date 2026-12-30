//! The release build of the mandate, vault and authority: the code pins, which native test contracts
//! cannot show, and the resources of every call for the largest group the contracts allow.
//! The pools and price feeds are the native fixtures, so their own cost is not in these figures.

#![allow(dead_code)]

mod asset_largest;
mod asset_world;

use asset_common::*;
use sync_tests::{FixtureOracle, UNIT};

use asset_world::*;

fn release(mode_: u32) -> Setup {
    let mut s = Setup::new(mode_);
    s.wasm = true;
    s
}

#[test]
fn other_code_at_a_pinned_address_is_refused() {
    let adopted = |w: &World| {
        let t = Terms::new(w.mode);
        w.propose("alice", "mandate-1", &t, w.now() + 100).unwrap();
        for m in MEMBERS {
            w.m().approve(&w.addr(m), &w.hash("mandate-1"));
        }
        outcome(w.m().try_activate(&w.hash("mandate-1")))
    };
    assert_eq!(adopted(&World::new(&release(mode::USDC_ONLY))), Ok(()));
    for vault in [true, false] {
        let w = World::new(&release(mode::USDC_ONLY));
        let at = if vault { &w.vault } else { &w.authority };
        w.env.register_at(at, FixtureOracle, ());
        assert_eq!(adopted(&w), Err("BadBinding"));
    }

    // A pool or price feed whose code changed takes no money and prices nothing.
    let other = |w: &World, at: &soroban_sdk::Address| {
        let wasm = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../target/wasm32v1-none/release/sync_asset_authority.wasm"
        ))
        .unwrap();
        w.env
            .register_at(at, wasm.as_slice(), (w.mandate.clone(), w.vault.clone()));
    };
    let w = World::active(&release(mode::USDC_ONLY), &Terms::new(mode::USDC_ONLY));
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let t = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    other(&w, &w.pools["p"]);
    assert_eq!(w.exec(&t), Err("PoolCodeMismatch"));

    let w = World::active(&release(mode::MIXED), &Terms::new(mode::MIXED));
    w.ratio("alice", 1_000 * UNIT, 4_000 * UNIT).unwrap();
    other(&w, &w.reflector);
    assert_eq!(w.deposit("bob", XLM, 100 * UNIT), Err("OracleCodeMismatch"));
}

/// Sixteen holders, two pools for each asset all holding money, sixteen live priced entries.
#[test]
fn every_call_of_the_largest_group_fits_one_transaction() {
    let mut s = release(mode::MIXED);
    s.pools = [("a", USDC), ("b", USDC), ("c", XLM), ("d", XLM)]
        .map(|(n, a)| (n.to_string(), a))
        .to_vec();
    asset_largest::every_call(s, |_, _, _| {});
}
