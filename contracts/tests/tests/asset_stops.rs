//! Random histories in which members also pause the group and stop the agent. Checked after every call: a stopped
//! agent stays stopped, a member can leave whenever they ask (or ask for the rest later), and nobody is paid more
//! than their part.

use asset_common::*;
use sync_common::Ticket;
use sync_tests::UNIT;


use crate::asset_world::*;

const PRICE: i128 = 2_500_000;
const TOLERANCE: i128 = 4;

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

fn priced(w: &World, usdc: i128, xlm: i128) -> i128 {
    usdc + if w.mode == mode::MIXED { xlm * PRICE / 10_000_000 } else { xlm }
}

/// The value of the whole vault and its shares.
fn whole(w: &World) -> (i128, i128) {
    let v = w.v().valuation();
    (priced(w, v.0, v.1), w.v().book().total_shares)
}

#[derive(Default, Debug)]
struct Done {
    supplies: u32,
    stops: u32,
    refused_after_stop: u32,
    left_while_stopped: u32,
    short: u32,
}

fn run(mode_: u32, seed: u64, done: &mut Done) {
    let mut terms = Terms::new(mode_);
    for a in &mut terms.asset {
        a.min_liquid_bps = 0;
    }
    terms.max_exposure_bps = 10_000;
    let w = World::active(&Setup::new(mode_), &terms);
    let mut rng = Rng(seed);
    let assets: &[u32] = match mode_ {
        mode::USDC_ONLY => &[USDC],
        mode::XLM_ONLY => &[XLM],
        _ => &[USDC, XLM],
    };
    let pools: std::vec::Vec<(std::string::String, u32)> = w.rules.clone();
    // Signed while the agent could still act: it must be worth nothing once it is stopped.
    let mut kept: Option<Ticket> = None;
    let mut stopped = false;

    for step in 0..200 {
        let who = MEMBERS[rng.below(4) as usize];
        let member = w.addr(who);
        let asset = assets[rng.below(assets.len() as u64) as usize];
        let (name, pool_asset) = &pools[rng.below(pools.len() as u64) as usize];
        let (pool, pool_asset) = (w.pools[name].clone(), *pool_asset);
        match rng.below(10) {
            0 | 1 => {
                let _ = w.deposit(who, asset, i128::from(rng.below(500) + 1) * UNIT);
            }
            2..=4 => {
                let free = w.v().book().free.get_unchecked(pool_asset);
                let t = w.ticket(action::SUPPLY, &pool, pool_asset, free / 2 + 1);
                if kept.is_none() {
                    kept = Some(w.ticket(action::SUPPLY, &pool, pool_asset, 1));
                }
                match w.exec(&t) {
                    Ok(_) => {
                        assert!(!stopped, "the agent acted after it was stopped, step {step}");
                        done.supplies += 1;
                    }
                    Err(_) => done.refused_after_stop += u32::from(stopped),
                }
            }
            5 if rng.below(8) == 0 => {
                if rng.below(2) == 0 {
                    w.m().pause(&member);
                } else {
                    w.m().revoke_agent(&member);
                }
                stopped = true;
                done.stops += 1;
            }
            6 => {
                // The pool loses some cash, so that an exit can run short.
                let held = w.balance(pool_asset, &pool);
                if held > 0 && rng.below(3) == 0 {
                    w.burn_from(pool_asset, &pool, held / 2);
                }
            }
            7 | 8 => {
                let have = w.v().shares(&member) - w.v().locked(&member);
                if have == 0 {
                    continue;
                }
                let part = if rng.below(2) == 0 { have } else { have / 3 + 1 };
                let (value, shares) = whole(&w);
                let fair = value * part / shares;
                match w.exit(who, part) {
                    Ok((usdc, xlm)) => {
                        let paid = priced(&w, usdc, xlm);
                        assert!(
                            paid <= fair + TOLERANCE,
                            "{who} was paid {paid} for a part worth {fair}, step {step}"
                        );
                        done.left_while_stopped += u32::from(stopped);
                    }
                    Err("NothingToPay") => assert!(part < 100, "{who} {part}"),
                    Err(_) => {
                        // What cannot be paid now can still be asked for, stopped or not.
                        done.short += 1;
                        let id = w.key();
                        let deadline = w.now() + 3 * 86_400;
                        w.v().request_redeem(&member, &part, &0, &0, &deadline, &id);
                        w.v().cancel_redeem(&member, &member, &id);
                    }
                }
            }
            _ => {
                w.at(w.now() + rng.below(3_000));
                w.feeds(PRICE, PRICE, 60, 600);
            }
        }
        if stopped {
            if let Some(t) = &kept {
                assert!(w.exec(t).is_err(), "a ticket signed before the stop was taken, step {step}");
            }
        }
    }

    // The group stays stopped, the pools pay again, and everybody leaves.
    w.m().revoke_agent(&w.addr("alice"));
    for (name, a) in &pools {
        token_send(&w, *a, &w.sink, &w.pools[name], w.balance(*a, &w.sink));
    }
    w.at(w.now() + 31 * 86_400);
    for who in MEMBERS {
        let shares = w.v().shares(&w.addr(who));
        if shares > 0 {
            match w.exit(who, shares) {
                Ok(_) => {}
                Err("NothingToPay") => assert!(shares < 100, "{who} {shares}"),
                Err(e) => panic!("{who} cannot leave: {e}"),
            }
        }
    }
}

#[test]
fn a_stopped_agent_stays_stopped_and_everyone_can_still_leave() {
    for mode_ in [mode::USDC_ONLY, mode::XLM_ONLY, mode::MIXED] {
        let mut done = Done::default();
        for seed in 1..=24_u64 {
            run(mode_, 0x2545_f491_4f6c_dd1d ^ (seed * 104_729), &mut done);
        }
        std::println!("mode {mode_}: {done:?}");
        assert!(done.supplies >= 10 && done.stops >= 10 && done.refused_after_stop >= 10, "{done:?}");
        assert!(done.left_while_stopped >= 10, "{done:?}");
    }
}
