//! The largest group the contracts allow, call by call. Shared by the fixture-pool and real-pool targets.

use asset_common::*;
use sync_tests::UNIT;

use crate::asset_world::*;

/// Testnet limits of one transaction, read from the network's settings.
const INSTRUCTIONS: i64 = 400_000_000;
const MEMORY: i64 = 41_943_040;
const FOOTPRINT_ENTRIES: u32 = 400;
const DISK_READ_ENTRIES: u32 = 200;
const DISK_READ_BYTES: u32 = 200_000;
const WRITE_ENTRIES: u32 = 200;
const WRITE_BYTES: u32 = 132_096;
const EVENT_BYTES: u32 = 16_384;

const PRICE: i128 = 2_500_000;

struct Measure {
    worst_instructions: i64,
    worst_footprint: u32,
}

impl Measure {
    /// Call directly after the contract call being measured.
    fn take(&mut self, w: &World, what: &str) {
        let r = w.env.cost_estimate().resources();
        let footprint = r.disk_read_entries + r.memory_read_entries + r.write_entries;
        std::println!(
            "| {what} | {} | {} | {footprint} | {} | {} | {} | {} | {} |",
            r.instructions,
            r.mem_bytes,
            r.write_entries,
            r.disk_read_entries,
            r.disk_read_bytes,
            r.write_bytes,
            r.contract_events_size_bytes,
        );
        assert!(r.instructions <= INSTRUCTIONS, "{what} instructions");
        assert!(r.mem_bytes <= MEMORY, "{what} memory");
        assert!(footprint <= FOOTPRINT_ENTRIES, "{what} footprint");
        assert!(
            r.disk_read_entries <= DISK_READ_ENTRIES,
            "{what} disk reads"
        );
        assert!(r.disk_read_bytes <= DISK_READ_BYTES, "{what} disk bytes");
        assert!(r.write_entries <= WRITE_ENTRIES, "{what} writes");
        assert!(r.write_bytes <= WRITE_BYTES, "{what} write bytes");
        assert!(r.contract_events_size_bytes <= EVENT_BYTES, "{what} events");
        self.worst_instructions = self.worst_instructions.max(r.instructions);
        self.worst_footprint = self.worst_footprint.max(footprint);
    }
}

fn names() -> std::vec::Vec<std::string::String> {
    (0..MAX_MEMBERS).map(|i| format!("m{i:02}")).collect()
}

/// New terms for `members`, approved by `approvers`.
fn offer(w: &World, name: &str, t: &Terms, approvers: &[std::string::String]) {
    w.propose(&t.members[0], name, t, w.now() + 30 * 86_400)
        .unwrap();
    for m in approvers {
        w.m().approve(&w.addr(m), &w.hash(name));
    }
}

fn later(w: &World, seconds: u64) {
    w.at(w.now() + seconds);
    w.feeds(PRICE, PRICE, 60, 600);
}

/// Every call of a group with sixteen holders, two pools for each asset all holding money and sixteen live
/// priced entries, measured and held against the limits. `lent` runs once per pool after it is supplied.
pub fn every_call(mut setup: Setup, lent: fn(&World, &str, u32)) {
    setup.members = names();
    let mut terms = Terms::new(mode::MIXED);
    terms.members = names();
    let w = World::new(&setup);
    let mut x = Measure {
        worst_instructions: 0,
        worst_footprint: 0,
    };
    std::println!("| call | instructions | memory | footprint | writes | disk reads | disk bytes | write bytes | event bytes |");
    std::println!("|---|---|---|---|---|---|---|---|---|");

    w.propose("m00", "mandate-1", &terms, w.now() + 100)
        .unwrap();
    x.take(&w, "propose, 16 members and 4 pool rules");
    for m in names() {
        w.m().approve(&w.addr(&m), &w.hash("mandate-1"));
    }
    x.take(&w, "approve");
    w.m().activate(&w.hash("mandate-1"));
    x.take(&w, "activate, first terms");

    for m in names() {
        w.ratio(&m, 1_000 * UNIT, 4_000 * UNIT).unwrap();
    }
    x.take(&w, "deposit_ratio");
    for m in &names()[..8] {
        for _ in 0..2 {
            w.deposit(m, XLM, 100 * UNIT).unwrap();
        }
    }
    x.take(&w, "deposit, priced, 16th entry");
    assert_eq!(w.v().priced().len(), 16);
    w.deposit("m00", USDC, UNIT).unwrap_err();
    for (pool, asset) in [("a", USDC), ("b", USDC), ("c", XLM), ("d", XLM)] {
        let part = w.v().book().free.get_unchecked(asset) * 40 / 100;
        w.supply(pool, asset, part).unwrap();
        x.take(&w, "execute SUPPLY");
        lent(&w, pool, asset);
    }
    let t = w.ticket(action::WITHDRAW, &w.pools["a"], USDC, UNIT);
    w.exec(&t).unwrap();
    x.take(&w, "execute WITHDRAW");
    let t = w.ticket(action::EXPENSE, &w.addr("payee"), USDC, UNIT);
    w.exec(&t).unwrap();
    x.take(&w, "execute EXPENSE, 16 holders checked");

    // Exits from all four positions.
    let shares = w.v().shares(&w.addr("m01"));
    // Leave little cash, so that every exit and unwind reaches the pools.
    for (pool, asset) in [("a", USDC), ("c", XLM)] {
        let total = w.v().valuation();
        let total = if asset == USDC { total.0 } else { total.1 };
        let free = w.v().book().free.get_unchecked(asset);
        w.supply(pool, asset, free - total / 10 - 2 * UNIT).unwrap();
    }
    w.exit("m01", shares).unwrap();
    x.take(&w, "redeem_in_kind, all shares");

    let m02 = w.addr("m02");
    let id = w.key();
    let held = w.v().shares(&m02);
    w.v()
        .request_redeem(&m02, &held, &0, &0, &(w.now() + 1_000), &id);
    x.take(&w, "request_redeem");
    // A queued exit larger than the cash left: one holder takes most of the cash first.
    for m in &names()[8..14] {
        let s = w.v().shares(&w.addr(m));
        let _ = w.exit(m, s);
    }
    for (pool, asset) in [("a", USDC), ("b", USDC), ("c", XLM), ("d", XLM)] {
        if outcome(w.v().try_unwind_for_exit(&m02, &id, &w.pools[pool], &asset)).is_ok() {
            x.take(&w, "unwind_for_exit");
        }
    }
    w.v().release_excess(&m02, &id);
    x.take(&w, "release_excess");
    w.v().process_redemption(&m02, &id);
    x.take(&w, "process_redemption");
    let m03 = w.addr("m03");
    let id = w.key();
    w.v()
        .request_redeem(&m03, &UNIT, &0, &0, &(w.now() + 1_000), &id);
    w.v().cancel_redeem(&m03, &m03, &id);
    x.take(&w, "cancel_redeem");
    w.v().keep_alive();
    x.take(&w, "keep_alive, vault");
    w.m().keep_alive();
    x.take(&w, "keep_alive, mandate");
    w.a().keep_alive();
    x.take(&w, "keep_alive, authority");

    // Everyone back in, then the last member leaves the terms and is later paid out.
    later(&w, 86_400);
    for m in names() {
        if w.v().shares(&w.addr(&m)) == 0 {
            let q = w.v().valuation();
            let part = |v: i128| v / 20;
            w.ratio(&m, part(q.0), part(q.1)).unwrap();
        }
    }
    assert_eq!(w.v().holders().len(), 16);
    let fifteen = names()[..15].to_vec();
    let mut t = terms.clone();
    t.members = fifteen.clone();
    offer(&w, "mandate-2", &t, &names());
    w.m().activate(&w.hash("mandate-2"));
    x.take(&w, "activate, 16 holders approving");
    offer(&w, "mandate-3", &t, &fifteen);
    later(&w, 7 * 86_400);
    w.m().activate(&w.hash("mandate-3"));
    x.take(&w, "activate, one holder absent");
    later(&w, 7 * 86_400);
    // The new terms need their own lease before money can be lent again.
    for (pool, asset) in [("a", USDC), ("b", USDC), ("c", XLM), ("d", XLM)] {
        let part = w.v().book().free.get_unchecked(asset) * 20 / 100;
        w.supply(pool, asset, part).unwrap();
    }
    w.v().pay_out_former(&w.addr("m00"), &w.addr("m15"));
    x.take(&w, "pay_out_former");

    std::println!(
        "worst: {} instructions, {} footprint entries",
        x.worst_instructions,
        x.worst_footprint
    );
}
