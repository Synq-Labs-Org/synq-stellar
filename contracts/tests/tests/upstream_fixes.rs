//! LOCAL_UPSTREAM checks of the review fixes against the real Blend v2 pool WASM, and the resource use of
//! the heaviest calls against testnet's per-transaction limits.

use soroban_sdk::{
    token::{StellarAssetClient, TokenClient},
    vec, Address,
};
use sync_common::{action, PoolRule};
use sync_group_vault::blend::{PoolClient, Request};

use super::*;

/// A sole founder's vault with a real position, 500 units as collateral, and a lender of the second asset.
fn debt_world(base: bool) -> (H, Blend, u64) {
    let mut h = world(Opts {
        members: 1,
        debt_asset_is_base: Some(base),
        ..Opts::default()
    });
    let b = blend(&h);
    h.pool = b.pool.clone();
    if !base {
        h.other_asset = b.xlm.clone();
    }
    h.activate(&h.params(1));
    let lender = Address::generate(&h.env);
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &b.xlm).mint(&lender, &(10_000 * UNIT));
    StellarAssetClient::new(&h.env, &b.xlm).mint(&h.members[0], &(1_000 * UNIT));
    PoolClient::new(&h.env, &b.pool).submit(
        &lender,
        &lender,
        &lender,
        &vec![
            &h.env,
            Request {
                request_type: 0,
                address: b.xlm.clone(),
                amount: 10_000 * UNIT,
            },
        ],
    );
    h.env.set_auths(&[]);
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    (h, b, root)
}

fn owed(h: &H, b: &Blend) -> u32 {
    PoolClient::new(&h.env, &b.pool)
        .get_positions(&h.vault)
        .liabilities
        .len()
}

fn exit_everything(h: &H, b: &Blend) {
    let m = h.members[0].clone();
    let id = h.request(&m, h.v().shares(&m));
    h.try_unwind(&m, id, &b.pool).unwrap().unwrap();
    h.redeem(id);
    assert_eq!(h.v().shares(&m), 0);
}

/// R06 upstream: one borrowed foreign unit plus a minute of real interest, then paused.
#[test]
fn upstream_r06_sole_founder_repays_foreign_debt_from_the_wallet_and_exits() {
    let (h, b, root) = debt_world(false);
    h.exec(&h.ticket(root, action::BORROW, 10 * UNIT));
    h.advance(60);
    let xlm = TokenClient::new(&h.env, &b.xlm);
    h.exec(&h.ticket(root, action::REPAY, xlm.balance(&h.vault)));
    assert_eq!(owed(&h, &b), 1, "interest leaves a residue");
    assert_eq!(code(h.v().try_valuation()), 315);
    let m = h.members[0].clone();
    h.pause(&m);
    let (wallet, vault) = (xlm.balance(&m), xlm.balance(&h.vault));
    let reduced = h
        .try_repay(&m, &b.pool, &b.xlm, UNIT, true)
        .unwrap()
        .unwrap();
    assert!(reduced > 0 && reduced < UNIT);
    assert_eq!(owed(&h, &b), 0);
    // The surplus came back and the vault keeps what it held.
    assert_eq!(xlm.balance(&m), wallet - reduced);
    assert_eq!(xlm.balance(&h.vault), vault);
    assert_eq!(xlm.allowance(&h.vault, &b.pool), 0);
    exit_everything(&h, &b);
}

/// R07 upstream and M6: a quote a few ledgers old is accepted, and a paused vault repays from idle cash.
#[test]
fn upstream_r07_interest_does_not_reject_deposits_and_idle_cash_clears_base_debt() {
    let (h, b, root) = debt_world(true);
    h.exec(&h.ticket(root, action::BORROW, 200 * UNIT));
    let q = h.quote();
    h.advance(5);
    assert!(h.val().debt > q.liabilities);
    let m = h.members[0].clone();
    h.try_deposit(&m, 10 * UNIT, 0, &h.key(), &h.hash(), &q)
        .unwrap()
        .unwrap();
    h.advance(86_400);
    h.pause(&m);
    let idle = h.val().idle;
    let debt = h.val().debt;
    let reduced = h
        .try_repay(&m, &b.pool, &h.asset, 300 * UNIT, false)
        .unwrap()
        .unwrap();
    assert_eq!(reduced, debt);
    assert_eq!((h.val().debt, h.val().idle), (0, idle - debt));
    assert_eq!(h.balance(&h.vault), h.val().idle);
    assert_eq!(h.token().allowance(&h.vault, &b.pool), 0);
    exit_everything(&h, &b);
}

// ---- exit buffer ----

/// A real pool with another lender and a borrower, so the vault's position earns interest between
/// transactions and can still be withdrawn in full. `a` deposits 600, `b` 400, `supply` is supplied.
fn earning(supply: i128) -> (H, Blend) {
    let mut h = world(Opts {
        min_liquid_bps: 0,
        max_exposure_bps: 10_000,
        ..Opts::default()
    });
    let b = blend(&h);
    h.pool = b.pool.clone();
    h.activate(&h.params(1));
    h.deposit(&h.members[0], 600 * UNIT);
    h.deposit(&h.members[1], 400 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, supply));
    let lender = Address::generate(&h.env);
    let borrower = Address::generate(&h.env);
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &h.asset).mint(&lender, &(2_000 * UNIT));
    PoolClient::new(&h.env, &b.pool).submit(
        &lender,
        &lender,
        &lender,
        &vec![
            &h.env,
            Request {
                request_type: 0,
                address: h.asset.clone(),
                amount: 2_000 * UNIT,
            },
        ],
    );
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
                amount: 1_500 * UNIT,
            },
        ],
    );
    h.env.set_auths(&[]);
    h.advance(86_400);
    (h, b)
}

fn claim(h: &H, id: u64) -> i128 {
    let v = h.val();
    h.v().request(&id).unwrap().shares * v.nav / v.total_shares
}

/// Lets interest accrue and checks the claim really moved.
fn accrue(h: &H, id: u64) {
    let before = claim(h, id);
    h.advance(400);
    assert!(claim(h, id) > before, "no interest accrued");
}

/// Executes and checks the member got the exact claim and nothing stays earmarked for the request.
fn pay(h: &H, id: u64, member: &Address) {
    let (due, cash) = (claim(h, id), h.balance(member));
    assert_eq!(h.redeem(id), due);
    assert_eq!(h.balance(member), cash + due);
    assert_eq!(h.v().request(&id), None);
}

#[test]
fn upstream_buffer_covers_interest_between_unwind_and_pay() {
    let (h, b) = earning(900 * UNIT);
    let a = h.members[0].clone();
    let id = h.request(&a, 600 * UNIT);
    let (due, idle) = (claim(&h, id), h.val().idle);
    assert_eq!(
        h.try_unwind(&a, id, &b.pool).unwrap().unwrap(),
        buffered(due) - idle
    );
    // The buffer does not make a covered request lack anything.
    assert_eq!(code(h.try_unwind(&a, id, &b.pool)), 327);
    accrue(&h, id);
    pay(&h, id, &a);
}

#[test]
fn upstream_buffer_survives_release_excess_and_the_agent() {
    let (h, b) = earning(900 * UNIT);
    let a = h.members[0].clone();
    let id = h.request(&a, 600 * UNIT);
    h.try_unwind(&a, id, &b.pool).unwrap().unwrap();
    let held = h.v().request(&id).unwrap().earmarked;
    h.no_auth();
    assert_eq!(h.v().release_excess(&id), 0);
    assert_eq!(h.v().request(&id).unwrap().earmarked, held);
    // Whatever is free, the agent cannot take the buffer.
    let free = h.val().idle - held;
    let root = 1;
    let mut t = h.ticket(root, action::SUPPLY, free + 1);
    t.pool = b.pool.clone();
    assert_eq!(code(h.try_exec(&t)), 325);
    accrue(&h, id);
    pay(&h, id, &a);
}

/// The last member out unwinds the whole position: the buffer is capped by what the vault holds.
#[test]
fn upstream_buffer_lets_the_last_member_leave_completely() {
    let (h, b) = earning(900 * UNIT);
    let (first, last) = (h.members[1].clone(), h.members[0].clone());
    let id = h.request(&first, 400 * UNIT);
    h.try_unwind(&first, id, &b.pool).unwrap().unwrap();
    accrue(&h, id);
    pay(&h, id, &first);
    let id = h.request(&last, 600 * UNIT);
    h.try_unwind(&last, id, &b.pool).unwrap().unwrap();
    h.advance(400);
    pay(&h, id, &last);
    assert_eq!(h.val().total_shares, 0);
    assert_eq!((h.val().positions, h.val().nav), (0, h.val().idle));
}

#[test]
fn upstream_buffer_lets_two_members_leave_at_once() {
    // With 100 idle beforehand, and with everything supplied.
    for supply in [900, 1_000] {
        let (h, b) = earning(supply * UNIT);
        let (a, c) = (h.members[0].clone(), h.members[1].clone());
        let ida = h.request(&a, 600 * UNIT);
        let idc = h.request(&c, 400 * UNIT);
        h.try_unwind(&a, ida, &b.pool).unwrap().unwrap();
        accrue(&h, idc);
        h.try_unwind(&c, idc, &b.pool).unwrap().unwrap();
        // With everything taken there may be nothing left to earn.
        h.advance(100);
        if supply == 1_000 {
            // The second unwinder got what was left, short of its claim by the first one's buffer:
            // it is paid after the first.
            h.no_auth();
            assert_eq!(code(h.v().try_execute_redeem(&idc)), 325);
        }
        pay(&h, ida, &a);
        if supply == 900 {
            // Both claims counted the same free 100 and the first payment used it: unwind once more.
            h.no_auth();
            assert_eq!(code(h.v().try_execute_redeem(&idc)), 325);
            h.try_unwind(&c, idc, &b.pool).unwrap().unwrap();
            h.advance(100);
        }
        pay(&h, idc, &c);
        assert_eq!(h.val().total_shares, 0);
    }
}

#[test]
fn upstream_buffer_applies_after_a_partial_unwind_of_an_illiquid_pool() {
    let (h, b, _) = near_full_pool(500 * UNIT, 300 * UNIT);
    let m = h.members[0].clone();
    let id = h.request(&m, 600 * UNIT);
    let got = h.try_unwind(&m, id, &b.pool).unwrap().unwrap();
    assert!(h.val().idle < claim(&h, id), "{got}");
    h.no_auth();
    assert_eq!(code(h.v().try_execute_redeem(&id)), 325);
    // Most of the borrowing is repaid; the rest keeps earning.
    let borrower = b.borrower.clone().unwrap();
    h.env.mock_all_auths();
    PoolClient::new(&h.env, &b.pool).submit(
        &borrower,
        &borrower,
        &borrower,
        &vec![
            &h.env,
            Request {
                request_type: 5,
                address: h.asset.clone(),
                amount: 500 * UNIT,
            },
        ],
    );
    h.env.set_auths(&[]);
    h.try_unwind(&m, id, &b.pool).unwrap().unwrap();
    accrue(&h, id);
    pay(&h, id, &m);
}

// ---- resources ----

/// Testnet per-transaction limits, read with `stellar network settings --network testnet` on 2026-12-23.
const MAX_INSTRUCTIONS: i64 = 400_000_000;
const MAX_MEMORY: i64 = 41_943_040;
const MAX_DISK_READS: u32 = 200;
const MAX_FOOTPRINT: u32 = 400;
const MAX_WRITES: u32 = 200;
const MAX_WRITE_BYTES: u32 = 132_096;
const MAX_EVENT_BYTES: u32 = 16_384;

fn measure(h: &H, what: &str) {
    let r = h.env.cost_estimate().resources();
    let footprint = r.memory_read_entries + r.disk_read_entries + r.write_entries;
    println!(
        "| {what} | {} | {} | {} | {} | {} | {} |",
        r.instructions,
        r.mem_bytes,
        r.memory_read_entries + r.disk_read_entries,
        r.write_entries,
        r.write_bytes,
        r.contract_events_size_bytes
    );
    assert!(r.instructions < MAX_INSTRUCTIONS, "{what}: {r:?}");
    assert!(r.mem_bytes < MAX_MEMORY, "{what}: {r:?}");
    assert!(r.disk_read_entries < MAX_DISK_READS, "{what}: {r:?}");
    assert!(footprint < MAX_FOOTPRINT, "{what}: {r:?}");
    assert!(r.write_entries < MAX_WRITES, "{what}: {r:?}");
    assert!(r.write_bytes < MAX_WRITE_BYTES, "{what}: {r:?}");
    assert!(
        r.contract_events_size_bytes < MAX_EVENT_BYTES,
        "{what}: {r:?}"
    );
}

/// The vault holds supply and collateral in 8 pools (two mandate versions of 4 rules).
fn eight_pools(members: u32, debt: bool) -> (H, Blend, u64) {
    let mut h = world(Opts {
        members,
        debt_asset_is_base: debt.then_some(true),
        min_liquid_bps: 0,
        max_exposure_bps: 10_000,
        max_action: 100_000 * UNIT,
        max_period_spend: 1_000_000 * UNIT,
        ..Opts::default()
    });
    let b = blend_n(&h, 8);
    h.pool = b.pools[0].clone();
    h.pool2 = b.pools[1].clone();
    let params = |h: &H, version, from: usize| {
        let mut p = h.params(version);
        let mut four = b.pools[from..from + 4].to_vec();
        four.sort();
        p.pools = vec![&h.env];
        for pool in four {
            p.pools.push_back(PoolRule {
                wasm_hash: h.wasm_hash(&pool),
                pool,
                max_exposure_bps: 10_000,
            });
        }
        p
    };
    let mut root = 0;
    for (version, from) in [(1, 0), (2, 4)] {
        h.activate(&params(&h, version, from));
        if version == 1 {
            for i in 0..members as usize {
                let m = h.members[i].clone();
                h.deposit(&m, 1_000 * UNIT);
            }
        }
        root = h.open_root();
        for pool in &b.pools[from..from + 4] {
            for act in [action::SUPPLY, action::SUPPLY_COLLATERAL] {
                let mut t = h.ticket(root, act, 50 * UNIT);
                t.pool = pool.clone();
                h.exec(&t);
            }
        }
    }
    (h, b, root)
}

/// With `SYNC_WASM_DIR` set the Sync contracts run as WASM, which is what the figures in the README are.
/// Without it their VM cost is missing, but the ledger footprint is the same.
#[test]
fn upstream_resources_with_16_members_and_8_pools() {
    println!("| call | instructions | memory bytes | entries read | entries written | bytes written | event bytes |");
    let (h, b, root) = eight_pools(16, false);
    let m = h.members[15].clone();
    h.advance(1_000);

    let mut t = h.ticket(root, action::SUPPLY, 10 * UNIT);
    t.pool = b.pools[7].clone();
    h.exec(&t);
    measure(&h, "execute supply");
    let mut t = h.ticket(root, action::WITHDRAW_COLLATERAL, 10 * UNIT);
    t.pool = b.pools[7].clone();
    h.exec(&t);
    measure(&h, "execute withdraw");
    h.deposit(&m, UNIT);
    measure(&h, "deposit");

    // Supply all idle cash, so the next exit has to unwind.
    let mut t = h.ticket(root, action::SUPPLY, h.val().idle);
    t.pool = b.pools[7].clone();
    h.exec(&t);
    // More than one pool holds, so each unwind takes both supply and collateral.
    let id = h.request(&m, 150 * UNIT);
    h.try_unwind(&m, id, &b.pools[0]).unwrap().unwrap();
    measure(&h, "unwind_for_exit");
    h.try_unwind(&m, id, &b.pools[1]).unwrap().unwrap();
    h.redeem(id);
    measure(&h, "execute_redeem");

    let (h, b, root) = eight_pools(1, true);
    let m = h.members[0].clone();
    let mut t = h.ticket(root, action::BORROW, 10 * UNIT);
    t.pool = b.pools[7].clone();
    h.exec(&t);
    measure(&h, "execute borrow (1 member)");
    let mut t = h.ticket(root, action::REPAY, UNIT);
    t.pool = b.pools[7].clone();
    h.exec(&t);
    measure(&h, "execute repay (1 member)");
    h.try_repay(&m, &b.pools[7], &h.asset, UNIT, true)
        .unwrap()
        .unwrap();
    measure(&h, "repay_debt from wallet (1 member)");
}

#[test]
fn n1_upstream_borrowed_asset_is_not_stranded() {
    let (h, b, root) = debt_world(false);
    let m = h.members[0].clone();
    let xlm = TokenClient::new(&h.env, &b.xlm);
    h.exec(&h.ticket(root, action::BORROW, 10 * UNIT));
    h.pause(&m);
    h.advance(60);
    let wallet = xlm.balance(&m);
    h.try_repay(&m, &b.pool, &b.xlm, 10 * UNIT, false)
        .unwrap()
        .unwrap();
    h.try_repay(&m, &b.pool, &b.xlm, 20 * UNIT, true)
        .unwrap()
        .unwrap();
    assert_eq!(owed(&h, &b), 0);
    exit_everything(&h, &b);
    assert_eq!(
        xlm.balance(&h.vault),
        0,
        "owner paid {} from the wallet; the borrowed tokens stay in the vault",
        wallet - xlm.balance(&m)
    );
}
