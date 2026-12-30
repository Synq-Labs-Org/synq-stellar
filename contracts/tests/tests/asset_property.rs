//! Random histories through the contracts in all three modes, with the books checked after every call.

use asset_common::*;
use soroban_sdk::BytesN;
use sync_tests::UNIT;

use crate::asset_world::*;

const PRICE: i128 = 2_500_000; // 0.25 USDC per XLM, the true price for the whole run
/// Atoms of rounding one call may leave against those already in: a couple per reserve.
const TOLERANCE: i128 = 4;

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
    /// From one atom to about two thousand units.
    fn amount(&mut self) -> i128 {
        let scale = 10_i128.pow(self.below(8) as u32 + 3);
        i128::from(self.below(2_000)) * scale / 1_000 + 1
    }
}

#[derive(Clone, Copy)]
struct Snapshot {
    value: i128,
    shares: i128,
}

fn snapshot(w: &World) -> Snapshot {
    let v = w.v().valuation();
    let xlm_value = if w.mode == mode::MIXED {
        v.1 * PRICE / 10_000_000
    } else {
        v.1
    };
    Snapshot {
        value: v.0 + xlm_value,
        shares: w.v().book().total_shares,
    }
}

/// Every token of `asset` is in one of these places.
fn everywhere(w: &World, asset: u32) -> i128 {
    let mut places: std::vec::Vec<_> = MEMBERS.iter().map(|m| w.addr(m)).collect();
    places.push(w.addr("payee"));
    places.push(w.vault.clone());
    places.push(w.sink.clone());
    places.extend(w.pools.values().cloned());
    places.iter().map(|p| w.balance(asset, p)).sum()
}

fn check(w: &World, supply: [i128; 2], clawed: bool) {
    let book = w.v().book();
    let holders = w.v().holders();
    assert!(holders.len() <= MAX_HOLDERS);
    let mut shares = 0;
    let mut locked = 0;
    for h in holders.iter() {
        let (s, l) = (w.v().shares(&h), w.v().locked(&h));
        assert!(s > 0 && (0..=s).contains(&l), "{s} {l}");
        shares += s;
        locked += l;
    }
    assert_eq!(shares, book.total_shares);
    assert_eq!(locked, book.locked);
    for a in [USDC, XLM] {
        let (free, earmarked) = (book.free.get_unchecked(a), book.earmarked.get_unchecked(a));
        assert!(free >= 0 && earmarked >= 0);
        // After a clawback the books are corrected by the next call that writes them.
        if !clawed {
            assert!(earmarked <= free);
            assert!(free <= w.balance(a, &w.vault));
        }
        assert_eq!(everywhere(w, a), supply[a as usize], "asset {a}");
    }
}

#[derive(Default)]
struct Done {
    deposits: u32,
    priced: u32,
    supplies: u32,
    withdrawals: u32,
    exits: u32,
    queued: u32,
    unwound: u32,
    processed: u32,
    expenses: u32,
}

fn run(mode_: u32, seed: u64, steps: u32, done: &mut Done) {
    let mut terms = Terms::new(mode_);
    for a in &mut terms.asset {
        a.min_liquid_bps = 0;
    }
    terms.max_exposure_bps = 10_000;
    let w = World::active(&Setup::new(mode_), &terms);
    let mut rng = Rng(seed);
    let supply = [everywhere(&w, USDC), everywhere(&w, XLM)];
    let assets: &[u32] = match mode_ {
        mode::USDC_ONLY => &[USDC],
        mode::XLM_ONLY => &[XLM],
        _ => &[USDC, XLM],
    };
    let pools: std::vec::Vec<(std::string::String, u32)> = w.rules.clone();
    let mut queue: std::vec::Vec<(&str, BytesN<32>)> = std::vec::Vec::new();
    let mut clawed = false;

    for _ in 0..steps {
        let who = MEMBERS[rng.below(4) as usize];
        let member = w.addr(who);
        let asset = assets[rng.below(assets.len() as u64) as usize];
        let (pool, pool_asset) = &pools[rng.below(pools.len() as u64) as usize];
        let (pool, pool_asset) = (w.pools[pool].clone(), *pool_asset);
        let before = snapshot(&w);
        let mut loss = false;
        match rng.below(18) {
            0 | 1 => {
                let amount = rng.amount();
                let allow = mode_ == mode::MIXED;
                let priced_before = w.v().priced().len();
                let r = outcome(w.v().try_deposit(
                    &member,
                    &member,
                    &asset,
                    &amount,
                    &0,
                    &w.hash("mandate-1"),
                    &(w.now() + 100),
                    &w.key(),
                    &allow,
                ));
                done.deposits += u32::from(r.is_ok());
                done.priced += u32::from(r.is_ok() && w.v().priced().len() >= priced_before.max(1));
            }
            2 if mode_ == mode::MIXED => {
                done.deposits += u32::from(w.ratio(who, rng.amount(), rng.amount() * 4).is_ok());
            }
            3 | 4 => {
                // Half the time all the cash, so that exits run short of it.
                let amount = if rng.below(2) == 0 {
                    w.v().book().free.get_unchecked(pool_asset)
                } else {
                    rng.amount()
                };
                let t = w.ticket(action::SUPPLY, &pool, pool_asset, amount);
                done.supplies += u32::from(w.exec(&t).is_ok());
            }
            5 => {
                let t = w.ticket(action::WITHDRAW, &pool, pool_asset, rng.amount());
                done.withdrawals += u32::from(w.exec(&t).is_ok());
            }
            6 => {
                let have = w.v().shares(&member) - w.v().locked(&member);
                let part = if rng.below(3) == 0 {
                    have
                } else {
                    have / (i128::from(rng.below(5)) + 2)
                };
                done.exits += u32::from(w.exit(who, part).is_ok());
            }
            7 => {
                let have = w.v().shares(&member) - w.v().locked(&member);
                let id = w.key();
                let r = w.v().try_request_redeem(
                    &member,
                    &(have - have / 2 * i128::from(rng.below(2))),
                    &0,
                    &0,
                    &(w.now() + 3 * 86_400),
                    &id,
                );
                if outcome(r).is_ok() {
                    done.queued += 1;
                    queue.push((who, id));
                }
            }
            8..=10 if !queue.is_empty() => {
                let k = rng.below(queue.len() as u64) as usize;
                let (owner, id) = queue[k].clone();
                let owner = w.addr(owner);
                match rng.below(5) {
                    0 | 1 => {
                        let r = outcome(w.v().try_unwind_for_exit(&owner, &id, &pool, &pool_asset));
                        done.unwound += u32::from(r.is_ok());
                    }
                    2 => {
                        if outcome(w.v().try_process_redemption(&owner, &id)).is_ok() {
                            done.processed += 1;
                            queue.remove(k);
                        }
                    }
                    3 => {
                        let _ = w.v().try_release_excess(&owner, &id);
                    }
                    _ => {
                        if outcome(w.v().try_cancel_redeem(&owner, &owner, &id)).is_ok() {
                            queue.remove(k);
                        }
                    }
                }
            }
            11 => {
                // Gains, and now and then a loss.
                let rate = w.pool_b_rate(&pool, pool_asset);
                loss = rng.below(4) == 0;
                let next = if loss {
                    rate * 97 / 100
                } else {
                    rate + rate / 997
                };
                set_rate(&w, &pool, pool_asset, next);
            }
            12 => {
                // The pool loses its cash, or gets it back.
                let held = w.balance(pool_asset, &pool);
                if held > 0 {
                    w.burn_from(
                        pool_asset,
                        &pool,
                        (held - i128::from(rng.below(100)) * UNIT).max(0),
                    );
                } else {
                    token_send(
                        &w,
                        pool_asset,
                        &w.sink,
                        &pool,
                        w.balance(pool_asset, &w.sink),
                    );
                }
            }
            13 => {
                // A donation, sometimes to the vault.
                let amount = rng.amount().min(w.balance(asset, &member));
                if amount > 0 {
                    token_send(&w, asset, &member, &w.vault, amount);
                }
            }
            14 => {
                let t = w.ticket(
                    action::EXPENSE,
                    &w.addr("payee"),
                    asset,
                    rng.amount() % (UNIT),
                );
                if w.exec(&t).is_ok() {
                    done.expenses += 1;
                    loss = true;
                }
            }
            15 if rng.below(10) == 0 => {
                let held = w.balance(asset, &w.vault);
                if held > 0 {
                    w.burn_from(asset, &w.vault, held / 10 + 1);
                    clawed = true;
                    loss = true;
                }
            }
            _ => {
                w.at(w.now() + rng.below(40_000));
                w.feeds(PRICE, PRICE, 60, 600);
            }
        }
        check(&w, supply, clawed);
        let after = snapshot(&w);
        // No call takes value per share from those already in, beyond rounding.
        if !loss && before.shares > 0 && after.shares > 0 {
            assert!(
                (after.value + TOLERANCE) * before.shares >= before.value * after.shares,
                "value per share fell: {} / {} to {} / {}",
                before.value,
                before.shares,
                after.value,
                after.shares
            );
        }
    }

    // With the pools able to pay again, everyone leaves and nothing is left owed.
    for (name, a) in &pools {
        token_send(&w, *a, &w.sink, &w.pools[name], w.balance(*a, &w.sink));
    }
    w.at(w.now() + 31 * 86_400);
    for (owner, id) in queue {
        let owner = w.addr(owner);
        w.env.set_auths(&[]);
        w.v().cancel_redeem(&owner, &owner, &id);
        w.env.mock_all_auths();
    }
    for who in MEMBERS {
        let shares = w.v().shares(&w.addr(who));
        if shares > 0 {
            match w.exit(who, shares) {
                Ok(_) => {}
                // A slice that rounds to nothing in every leg.
                Err("NothingToPay") => assert!(shares < 100, "{who} {shares}"),
                Err(e) => panic!("{who} cannot leave: {e}"),
            }
        }
        check(&w, supply, false);
    }
}

#[test]
fn random_histories_keep_the_books_in_every_mode() {
    for mode_ in [mode::USDC_ONLY, mode::XLM_ONLY, mode::MIXED] {
        let mut done = Done::default();
        for seed in 1..=16_u64 {
            run(
                mode_,
                0x9e37_79b9_7f4a_7c15 ^ (seed * 7_919),
                250,
                &mut done,
            );
        }
        let counts = [
            done.deposits,
            done.supplies,
            done.withdrawals,
            done.exits,
            done.queued,
            done.unwound,
            done.processed,
            done.expenses,
        ];
        std::println!("mode {mode_}: {counts:?} priced {}", done.priced);
        assert!(counts.iter().all(|n| *n >= 10), "{counts:?}");
        assert!(mode_ != mode::MIXED || done.priced >= 10);
    }
}
