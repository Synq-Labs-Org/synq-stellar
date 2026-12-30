//! LOCAL_UPSTREAM: what the vault gets out of the pinned upstream Blend v2 pool, over random reserves and
//! positions, written down for the server's reading of the same question
//! (packages/asset-groups/test/pool-facts.test.ts). Every verdict here is the vault's own: an exit that
//! takes from the pool or is refused, and `unwind_for_exit`, which takes the most the pool pays now.
//!
//! `cargo test -p sync-tests --features upstream --test upstream_payable`; with `WRITE_VECTORS=1` the
//! file is written again instead of compared.

#![allow(dead_code)]

mod asset_world;
mod upstream_pools;

use std::format;
use std::string::{String, ToString};
use std::vec::Vec;

use asset_common::*;
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{token::StellarAssetClient, vec, Address, Env};
use sync_group_vault::blend::{PoolClient, Request};
use sync_tests::UNIT;

use asset_world::*;
use upstream_pools::{deploy_pools, pool};

const FILE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/asset-groups/test/fixtures/payable.json"
);
const CASES: u64 = 240;
const SCALAR_7: i128 = 10_000_000;
const SCALAR_12: i128 = 1_000_000_000_000;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    /// An amount between `low` and `high`, not a round number.
    fn between(&mut self, low: i128, high: i128) -> i128 {
        low + (self.next() as i128).rem_euclid(high - low + 1)
    }
}

fn blend(e: &Env, usdc: &Address, xlm: &Address, count: u32) -> Vec<Address> {
    deploy_pools(e, &Address::generate(e), usdc, xlm, count).0
}

fn submit(w: &World, name: &str, who: &str, kind: u32, asset: u32, amount: i128) -> bool {
    let from = w.addr(who);
    let request = Request {
        request_type: kind,
        address: w.token(asset),
        amount,
    };
    PoolClient::new(&w.env, &w.pools[name])
        .try_submit(&from, &from, &from, &vec![&w.env, request])
        .is_ok()
}

fn borrow(w: &World, name: &str, asset: u32, amount: i128) -> bool {
    let who = format!("borrower-{name}");
    let collateral = amount * 10 + 1_000 * UNIT;
    w.mint(1 - asset, &w.addr(&who), collateral);
    submit(w, name, &who, 2, 1 - asset, collateral) && submit(w, name, &who, 4, asset, amount)
}

/// What the pool holds and owes now, and what the vault holds in it: all the server reads.
struct Reserve {
    b_tokens: i128,
    b_rate: i128,
    b_supply: i128,
    d_rate: i128,
    d_supply: i128,
    cash: i128,
}

fn reserve(w: &World, name: &str, asset: u32) -> Reserve {
    let at = pool::Client::new(&w.env, &w.pools[name]);
    let r = at.get_reserve(&w.token(asset));
    Reserve {
        b_tokens: at
            .get_positions(&w.vault)
            .supply
            .get(r.config.index)
            .unwrap_or(0),
        b_rate: r.data.b_rate,
        b_supply: r.data.b_supply,
        d_rate: r.data.d_rate,
        d_supply: r.data.d_supply,
        cash: w.balance(asset, &w.pools[name]),
    }
}

/// Only to choose share counts near the edge of what a pool pays; no verdict comes from it.
fn edge(r: &Reserve, total: i128) -> i128 {
    let up = |a: i128, b: i128, c: i128| (a * b + c - 1) / c;
    let kept = if r.d_supply > 0 {
        let owed = up(r.d_supply, r.d_rate, SCALAR_12);
        up(up(owed, SCALAR_7, SCALAR_7 - 1), SCALAR_12, r.b_rate)
    } else {
        0
    };
    let free = (r.b_supply - kept).max(0) * r.b_rate / SCALAR_12;
    let most = free.min(r.cash).max(0);
    // The most shares whose part is worth no more than that.
    let (mut low, mut high) = (0, total);
    while low < high {
        let mid = (low + high + 1) / 2;
        if (r.b_tokens * mid / total) * r.b_rate / SCALAR_12 <= most {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    low
}

fn line(r: &Reserve) -> String {
    format!(
        "{{\"bTokens\":\"{}\",\"bRate\":\"{}\",\"bSupply\":\"{}\",\"dRate\":\"{}\",\"dSupply\":\"{}\",\"cash\":\"{}\"}}",
        r.b_tokens, r.b_rate, r.b_supply, r.d_rate, r.d_supply, r.cash
    )
}

#[derive(Default)]
struct Seen {
    exit_yes: u32,
    exit_no: u32,
    last: u32,
    most_some: u32,
    most_none: u32,
    most_all: u32,
    two: u32,
    status: std::collections::BTreeSet<u32>,
}

fn case(seed: u64, seen: &mut Seen) -> String {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let asset = if rng.below(4) == 0 { XLM } else { USDC };
    let mode_ = asset;
    let two = rng.below(5) == 0;
    let names: &[&str] = if two { &["p", "q"] } else { &["p"] };

    let mut setup = Setup::new(mode_);
    setup.deploy = Some(blend);
    setup.pools = names.iter().map(|n| (n.to_string(), asset)).collect();
    let mut terms = Terms::new(mode_);
    for t in terms.asset.iter_mut() {
        t.min_liquid_bps = 0;
    }
    terms.max_exposure_bps = 10_000;
    let w = World::active(&setup, &terms);

    // What the queued request can show exactly needs one holder; so does "the last member".
    let most = !two && rng.below(3) == 0;
    let alone = most || rng.below(2) == 0;
    let deposit = rng.between(10 * UNIT, 5_000 * UNIT);
    w.deposit("alice", asset, deposit).unwrap();
    if !alone {
        w.deposit("bob", asset, rng.between(2 * UNIT, 3_000 * UNIT))
            .unwrap();
    }
    // Everything goes to the pools, so that no cash of the group stands in for them.
    let cash = w.balance(asset, &w.vault);
    let first = if two {
        rng.between(UNIT, cash - UNIT)
    } else {
        cash
    };
    w.supply("p", asset, first).unwrap();
    if two {
        w.supply("q", asset, cash - first).unwrap();
    }

    for name in names {
        // Others lend to the pool too, a little or a lot.
        if rng.below(2) == 0 {
            let other = rng.between(UNIT, 4_000 * UNIT);
            w.mint(asset, &w.addr("lender"), other);
            assert!(submit(&w, name, "lender", 0, asset, other));
        }
        // Loans, up to the pool's own limit of 95%.
        let supplied = {
            let r = reserve(&w, name, asset);
            r.b_supply * r.b_rate / SCALAR_12
        };
        let bps = match rng.below(5) {
            0 => 0,
            1 => 9_500,
            _ => rng.between(1, 9_499),
        };
        let amount = supplied * bps / 10_000;
        if amount > 0 {
            assert!(borrow(&w, name, asset, amount - 1), "{seed}: borrow");
        }
        if rng.below(8) == 0 {
            // Somebody sends the pool money it did not ask for.
            let gift = rng.between(1, 100 * UNIT);
            StellarAssetClient::new(&w.env, &w.token(asset)).mint(&w.pools[*name], &gift);
        }
    }
    // Interest: rates stop being round, and utilisation can pass the limit for new loans.
    let wait = match rng.below(4) {
        0 => 0,
        1 => rng.below(3_600),
        2 => rng.below(30 * 86_400),
        _ => rng.below(900 * 86_400),
    };
    w.at(w.now() + wait);

    // On ice (2) and frozen (4): no new loans or deposits, and money still comes out.
    let status = [1, 1, 2, 4][rng.below(4) as usize];
    if status != 1 {
        for name in names {
            pool::Client::new(&w.env, &w.pools[*name]).set_status(&status);
        }
    }
    seen.status.insert(status);
    if two {
        seen.two += 1;
    }

    let alice = w.addr("alice");
    let total = w.v().book().total_shares;
    let held = w.v().shares(&alice);
    let reserves: Vec<Reserve> = names.iter().map(|n| reserve(&w, n, asset)).collect();
    let pools = reserves.iter().map(line).collect::<Vec<_>>().join(",");
    assert_eq!(w.balance(asset, &w.vault), 0, "{seed}: cash left");

    let head = format!(
        "{{\"seed\":{seed},\"status\":{status},\"totalShares\":\"{total}\",\"pools\":[{pools}]"
    );
    if most {
        // All shares queued: the vault asks each pool for the whole position and takes what it pays.
        let id = w.key();
        w.v()
            .request_redeem(&alice, &held, &0, &0, &(w.now() + 20 * 86_400), &id);
        let got = match outcome(
            w.v()
                .try_unwind_for_exit(&alice, &id, &w.pools["p"], &asset),
        ) {
            Ok(got) => got,
            Err("InsufficientLiquidity") => 0,
            Err(other) => panic!("{seed}: unwind {other}"),
        };
        let r = &reserves[0];
        if got == 0 {
            seen.most_none += 1;
        } else if got == r.b_tokens * r.b_rate / SCALAR_12 {
            seen.most_all += 1;
        } else {
            seen.most_some += 1;
        }
        return format!("{head},\"most\":\"{got}\"}}");
    }

    let near = edge(&reserves[0], total);
    let shares = match rng.below(6) {
        0 => near,
        1 => near + 1,
        2 => near - 1,
        3 => held,
        _ => rng.between(1, held),
    }
    .clamp(1, held);
    let ok = match w.exit("alice", shares) {
        // So few shares that their part rounds to nothing: no pool stood in the way.
        Ok(_) | Err("NothingToPay") => true,
        Err("InsufficientLiquidity") => false,
        Err(other) => panic!("{seed}: exit {other}"),
    };
    if ok {
        seen.exit_yes += 1;
    } else {
        seen.exit_no += 1;
    }
    if shares == total {
        seen.last += 1;
    }
    format!("{head},\"shares\":\"{shares}\",\"exits\":{ok}}}")
}

#[test]
fn what_the_vault_gets_from_the_real_pool() {
    let mut seen = Seen::default();
    let cases: Vec<String> = (1..=CASES).map(|seed| case(seed, &mut seen)).collect();
    // The hard places are all reached.
    assert!(
        seen.exit_yes > 30 && seen.exit_no > 30,
        "exits {} {}",
        seen.exit_yes,
        seen.exit_no
    );
    assert!(seen.last > 10, "last member {}", seen.last);
    assert!(
        seen.most_some > 10 && seen.most_all > 5 && seen.most_none + seen.most_some > 10,
        "most {} {} {}",
        seen.most_none,
        seen.most_some,
        seen.most_all
    );
    assert!(seen.two > 10);
    assert_eq!(seen.status.len(), 3);
    let text = format!("[\n{}\n]\n", cases.join(",\n"));
    if std::env::var_os("WRITE_VECTORS").is_some() {
        std::fs::write(FILE, &text).unwrap();
        return;
    }
    let written = std::fs::read_to_string(FILE).expect("write the file with WRITE_VECTORS=1");
    assert!(
        written == text,
        "the vault or the pool answers otherwise than the file says"
    );
}
