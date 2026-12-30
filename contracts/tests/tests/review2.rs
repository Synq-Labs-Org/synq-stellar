use sync_common::action;
use sync_tests::*;

// N1: borrowed second-asset tokens held by the vault cannot be used by repay_debt and are stranded.
#[test]
fn n1_held_borrowed_asset_can_repay_while_paused() {
    let h = H::with(Opts {
        members: 1,
        debt_asset_is_base: Some(false),
        ..Opts::default()
    });
    let m = h.members[0].clone();
    h.deposit(&m, 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 100 * UNIT));
    h.pause(&m);
    let held = soroban_sdk::token::Client::new(&h.env, &h.other_asset).balance(&h.vault);
    assert_eq!(held, 100 * UNIT);
    let r = h.try_repay(&m, &h.pool, &h.other_asset, held, false);
    assert!(
        r.is_ok(),
        "vault holds {held} of the debt asset but cannot spend it: {r:?}"
    );
}

// Randomised check of the earmark invariants and "every exit payable".
#[test]
fn n_fuzz_earmarks() {
    for seed in 1u64..=60 {
        let h = H::new();
        let mut x = seed.wrapping_mul(0x9E3779B97F4A7C15);
        let mut rnd = move |n: u64| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x % n
        };
        for m in h.members.clone() {
            h.deposit(&m, (100 + rnd(900) as i128) * UNIT + rnd(1000) as i128);
        }
        let root = h.open_root();
        let mut reqs: std::vec::Vec<(usize, u64)> = vec![];
        for step in 0..120 {
            let i = rnd(3) as usize;
            let m = h.members[i].clone();
            match rnd(8) {
                0 => {
                    let free = h.v().shares(&m) - h.v().locked(&m);
                    if free > 10 {
                        let s = 1 + (rnd(1_000_000) as i128 * free) / 1_000_000;
                        reqs.push((i, h.request(&m, s)));
                    }
                }
                1 if !reqs.is_empty() => {
                    let (j, id) = reqs[rnd(reqs.len() as u64) as usize];
                    let _ = h.try_unwind(&h.members[j], id, &h.pool);
                }
                2 if !reqs.is_empty() => {
                    let k = rnd(reqs.len() as u64) as usize;
                    h.no_auth();
                    if h.v().try_execute_redeem(&reqs[k].1).is_ok() {
                        reqs.remove(k);
                    }
                }
                3 if !reqs.is_empty() => {
                    let k = rnd(reqs.len() as u64) as usize;
                    h.cancel(&h.members[reqs[k].0], reqs[k].1);
                    reqs.remove(k);
                }
                4 => {
                    let v = h.val();
                    let amt = v.idle * (1 + rnd(90) as i128) / 100;
                    if amt > 0 {
                        let _ = h.try_exec(&h.ticket(root, action::SUPPLY, amt));
                    }
                }
                5 => {
                    let bps = rnd(41) as i128 - 20;
                    h.move_rate(&h.pool, bps);
                }
                6 if !reqs.is_empty() => {
                    let id = reqs[rnd(reqs.len() as u64) as usize].1;
                    h.no_auth();
                    let _ = h.v().try_release_excess(&id);
                }
                _ => h.advance(10),
            }
            let total: i128 = reqs
                .iter()
                .map(|(_, id)| h.v().request(id).unwrap().earmarked)
                .sum();
            assert!(
                total <= h.val().idle,
                "seed {seed} step {step}: earmarks {total} > idle {}",
                h.val().idle
            );
        }
        for (j, id) in reqs.drain(..) {
            h.cancel(&h.members[j], id);
        }
        // Everyone asks to leave at once, then retries until done.
        let mut open: std::vec::Vec<(usize, u64)> = vec![];
        for (i, m) in h.members.clone().iter().enumerate() {
            let s = h.v().shares(m);
            if s > 0 {
                open.push((i, h.request(m, s)));
            }
        }
        for _ in 0..6 {
            for &(j, id) in &open {
                let _ = h.try_unwind(&h.members[j], id, &h.pool);
            }
            open.retain(|&(_, id)| {
                h.no_auth();
                h.v().try_execute_redeem(&id).is_err()
            });
        }
        let v = h.val();
        assert!(
            open.is_empty(),
            "seed {seed}: {} exits stuck, {v:?}",
            open.len()
        );
    }
}
