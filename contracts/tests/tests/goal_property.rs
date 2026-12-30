//! Random histories of several goals sharing coins, beside a real group vault whose money is partly
//! lent, paused, drained or queued. Every result is predicted by a model; the books and every wallet are
//! compared after every call; each history ends by getting every giver's money out with nobody but
//! the giver.

use std::collections::BTreeMap;

use asset_common::{mode, USDC, XLM};
use soroban_sdk::BytesN;
use sync_goal_vault::{State, Terms};
use sync_tests::UNIT;

use crate::asset_world::account;
use crate::goal_world::*;

const PEOPLE: [&str; 4] = ["alice", "bob", "carol", "dave"];
const PAYEES: [&str; 3] = ["payee", "bob", "nobody"];

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}

struct Model {
    id: BytesN<32>,
    asset: u32,
    payee: usize,
    members: usize,
    target: i128,
    deadline: u64,
    state: State,
    full_at: u64,
    given: BTreeMap<usize, i128>,
}

impl Model {
    fn raised(&self) -> i128 {
        self.given.values().sum()
    }
}

struct Run {
    g: G,
    goals: std::vec::Vec<Model>,
    frozen: std::vec::Vec<&'static str>,
    paid: u32,
    sent: u32,
    vaulted: u32,
    vault_refused: u32,
    taken: u32,
}

impl Run {
    fn payee(&self, i: usize) -> soroban_sdk::Address {
        match PAYEES[i] {
            "nobody" => account(&self.g.w.env, 0x55),
            name => self.g.w.addr(name),
        }
    }

    fn blocked(&self, who: &str) -> bool {
        self.frozen.contains(&who)
    }

    fn wallets(&self) -> std::vec::Vec<i128> {
        let mut all = std::vec::Vec::new();
        for asset in [USDC, XLM] {
            for who in ["alice", "bob", "carol", "dave", "payee"] {
                all.push(self.g.w.balance(asset, &self.g.w.addr(who)));
            }
        }
        all
    }

    fn slot(asset: u32, person: usize) -> usize {
        asset as usize * 5 + person
    }

    /// The books of every goal, and the contract's balance against them.
    fn check(&self) {
        let mut owed = [0_i128; 2];
        for m in &self.goals {
            let goal = self.g.c().goal(&m.id).unwrap();
            assert_eq!((goal.state, goal.full_at), (m.state, m.full_at));
            assert_eq!(goal.raised, m.raised());
            assert!(goal.raised >= 0 && goal.raised <= m.target);
            for (p, who) in PEOPLE.iter().enumerate() {
                assert_eq!(
                    self.g.given(&m.id, who),
                    m.given.get(&p).copied().unwrap_or(0)
                );
            }
            if m.state != State::Paid {
                owed[m.asset as usize] += goal.raised;
            }
        }
        for asset in [USDC, XLM] {
            assert_eq!(self.g.w.balance(asset, &self.g.at), owed[asset as usize]);
        }
    }

    fn create(&mut self, r: &mut Rng) {
        let asset = if r.below(4) == 0 { XLM } else { USDC };
        let payee = r.below(if asset == USDC { 3 } else { 2 }) as usize;
        let members = 2 + r.below(3) as usize;
        let target = i128::from(r.below(60) + 1) * UNIT;
        let deadline = self.g.w.now() + (r.below(20) + 1) * DAY;
        let salt = self.goals.len() as u8 + 1;
        let terms = Terms {
            creator: self.g.w.addr("alice"),
            members: self.g.addrs(&PEOPLE[..members]),
            token: self.g.w.token(asset),
            payee: self.payee(payee),
            target,
            deadline,
            ..self.g.terms(target, salt)
        };
        let id = self.g.create(&terms).unwrap();
        self.goals.push(Model {
            id,
            asset,
            payee,
            members,
            target,
            deadline,
            state: State::Open,
            full_at: 0,
            given: BTreeMap::new(),
        });
    }

    /// The goal's own refusal of a gift, if it has one.
    fn refusal(&self, m: &Model, p: usize, amount: i128) -> Option<&'static str> {
        if m.state != State::Open {
            Some("NotOpen")
        } else if self.g.w.now() > m.deadline {
            Some("DeadlinePassed")
        } else if p >= m.members {
            Some("NotMember")
        } else if amount <= 0 {
            Some("BadAmount")
        } else if amount > m.target - m.raised() {
            Some("OverTarget")
        } else {
            None
        }
    }

    fn amount(r: &mut Rng, around: i128) -> i128 {
        match r.below(6) {
            0 => around,
            1 => around + 1,
            2 => 0,
            _ => (around * i128::from(r.below(100) + 1) / 100).max(1),
        }
    }

    fn booked(&mut self, i: usize, p: usize, amount: i128) {
        let now = self.g.w.now();
        let m = &mut self.goals[i];
        *m.given.entry(p).or_insert(0) += amount;
        if m.raised() == m.target {
            m.full_at = now;
        }
    }

    fn unbooked(&mut self, i: usize, p: usize, amount: i128) {
        let m = &mut self.goals[i];
        let left = m.given[&p] - amount;
        if left == 0 {
            m.given.remove(&p);
        } else {
            m.given.insert(p, left);
        }
        m.full_at = 0;
    }

    /// One random call; `before` and the returned changes are the wallets the model expects.
    fn step(&mut self, r: &mut Rng) {
        if self.goals.len() < 6 && (self.goals.is_empty() || r.below(20) == 0) {
            self.create(r);
        }
        let i = r.below(self.goals.len() as u64) as usize;
        let p = r.below(4) as usize;
        let who = PEOPLE[p];
        let (id, asset) = (self.goals[i].id.clone(), self.goals[i].asset);
        let mut want = self.wallets();
        match r.below(16) {
            0..=3 => {
                let m = &self.goals[i];
                let amount = Self::amount(r, m.target - m.raised());
                let refusal = self.refusal(m, p, amount);
                let got = self.g.give(who, &id, amount);
                match refusal {
                    Some(e) => assert_eq!(got, Err(e)),
                    None if self.blocked(who) => assert!(got.is_err()),
                    None => {
                        got.unwrap();
                        want[Self::slot(asset, p)] -= amount;
                        self.booked(i, p, amount);
                    }
                }
            }
            4 | 5 => {
                let m = &self.goals[i];
                let had = m.given.get(&p).copied().unwrap_or(0);
                let amount = Self::amount(r, had);
                let refusal = if m.state == State::Paid {
                    Some("NotOpen")
                } else if m.state == State::Open
                    && m.raised() == m.target
                    && self.g.w.now() <= m.full_at + WEEK
                {
                    Some("Committed")
                } else if amount <= 0 {
                    Some("BadAmount")
                } else if amount > had {
                    Some("NotEnough")
                } else {
                    None
                };
                let got = self.g.take(who, &id, amount);
                match refusal {
                    Some(e) => assert_eq!(got, Err(e)),
                    None if self.blocked(who) => assert!(got.is_err()),
                    None => {
                        got.unwrap();
                        want[Self::slot(asset, p)] += amount;
                        self.unbooked(i, p, amount);
                        self.taken += 1;
                    }
                }
            }
            6 => {
                let m = &self.goals[i];
                let (state, full, payee, target) =
                    (m.state, m.raised() == m.target, m.payee, m.target);
                let got = self.g.pay(&id);
                if state != State::Open {
                    assert_eq!(got, Err("NotOpen"));
                } else if !full {
                    assert_eq!(got, Err("NotFull"));
                } else if PAYEES[payee] == "nobody" || self.blocked(PAYEES[payee]) {
                    assert!(got.is_err());
                } else {
                    got.unwrap();
                    let person = if payee == 0 { 4 } else { 1 };
                    want[Self::slot(asset, person)] += target;
                    self.goals[i].state = State::Paid;
                    self.paid += 1;
                }
            }
            7 => {
                let m = &self.goals[i];
                let had = m.given.get(&p).copied().unwrap_or(0);
                let missed = self.g.w.now() > m.deadline && m.raised() < m.target;
                let refusal = match m.state {
                    State::Paid => Some("NotOpen"),
                    State::Open if !missed => Some("NotMissed"),
                    _ if had == 0 => Some("NotEnough"),
                    _ => None,
                };
                let got = self.g.send_back(&id, who);
                match refusal {
                    Some(e) => assert_eq!(got, Err(e)),
                    None if self.blocked(who) => assert!(got.is_err()),
                    None => {
                        got.unwrap();
                        want[Self::slot(asset, p)] += had;
                        self.unbooked(i, p, had);
                        self.sent += 1;
                    }
                }
            }
            8 => {
                if r.below(3) == 0 {
                    let got = self.g.cancel(&id);
                    if self.goals[i].state == State::Open {
                        got.unwrap();
                        self.goals[i].state = State::Cancelled;
                    } else {
                        assert_eq!(got, Err("NotOpen"));
                    }
                }
            }
            9 | 10 => return self.vault_gift(r, i, p),
            11 => {
                let step = match r.below(4) {
                    0 => 8 * DAY,
                    1 => WEEK,
                    2 => 1,
                    _ => r.below(DAY) + 1,
                };
                self.g.w.at(self.g.w.now() + step);
            }
            12 => {
                let name = ["alice", "bob", "carol", "payee"][r.below(4) as usize];
                if let Some(at) = self.frozen.iter().position(|f| *f == name) {
                    self.frozen.remove(at);
                    self.g.w.unblock(&self.g.w.addr(name));
                } else if r.below(3) == 0 {
                    self.frozen.push(name);
                    self.g.w.block(&self.g.w.addr(name));
                }
            }
            _ => return self.meddle(r, p),
        }
        assert_eq!(self.wallets(), want);
    }

    fn vault_gift(&mut self, r: &mut Rng, i: usize, p: usize) {
        let who = PEOPLE[p];
        let w = &self.g.w;
        let address = w.addr(who);
        let held = w.v().shares(&address);
        let m = &self.goals[i];
        let shares = Self::amount(r, held);
        let amount = Self::amount(r, (m.target - m.raised()).min(shares.max(1)));
        // What a client asks for: at least the amount in the goal's coin, or nothing at all.
        let min = match r.below(3) {
            0 => 0,
            _ => amount.max(0),
        };
        let min = if m.asset == USDC { (min, 0) } else { (0, min) };
        let refusal = self.refusal(m, p, amount);
        let before = (self.wallets(), held, w.v().book(), self.g.held());
        let got = self.g.from_vault(who, &m.id, amount, shares, min);
        let after = (
            self.wallets(),
            self.g.w.v().shares(&address),
            self.g.w.v().book(),
            self.g.held(),
        );
        match got {
            Ok(()) => {
                assert_eq!(refusal, None);
                assert_eq!(after.1, held - shares);
                for (slot, (a, b)) in after.0.iter().zip(&before.0).enumerate() {
                    if slot % 5 != p {
                        assert_eq!(a, b, "someone else's wallet moved");
                    }
                }
                // Never worse off than redeeming and then giving.
                if min != (0, 0) {
                    assert!(after.0[Self::slot(m.asset, p)] >= before.0[Self::slot(m.asset, p)]);
                }
                self.booked(i, p, amount);
                self.vaulted += 1;
            }
            Err(e) => {
                if let Some(want) = refusal {
                    assert_eq!(e, want);
                } else {
                    self.vault_refused += 1;
                }
                assert_eq!(after, before, "{e}");
            }
        }
    }

    /// The group does what groups do; none of it touches a goal.
    fn meddle(&mut self, r: &mut Rng, p: usize) {
        let w = &self.g.w;
        let who = PEOPLE[p];
        let unit = i128::from(r.below(50) + 1) * UNIT;
        match r.below(7) {
            0 | 1 => {
                let _ = w.deposit(who, USDC, unit);
            }
            2 => {
                let _ = w.supply("p", USDC, unit);
            }
            3 => {
                let pool = w.pools["p"].clone();
                let cash = w.balance(USDC, &pool);
                if r.below(2) == 0 {
                    w.burn_from(USDC, &pool, cash);
                } else {
                    w.mint(USDC, &pool, 500 * UNIT);
                }
            }
            4 => {
                if r.below(4) == 0 {
                    w.m().pause(&w.addr(who));
                }
            }
            5 => {
                let m = w.addr(who);
                let free = w.v().shares(&m) - w.v().locked(&m);
                if free > 1 {
                    let _ = w.v().try_request_redeem(
                        &m,
                        &(free / 2),
                        &0,
                        &0,
                        &(w.now() + DAY),
                        &w.key(),
                    );
                }
            }
            _ => {
                let _ = w.exit(who, unit);
            }
        }
    }

    /// Everything still booked leaves with the giver's own signature at most, a frozen or missing payee
    /// and a gone creator notwithstanding. A frozen giver waits for their own unfreezing.
    fn drain(&mut self) {
        for who in std::mem::take(&mut self.frozen) {
            if who != "payee" {
                self.g.w.unblock(&self.g.w.addr(who));
            } else {
                self.frozen.push(who);
            }
        }
        self.g.w.at(self.g.w.now() + 30 * DAY);
        for i in 0..self.goals.len() {
            if self.goals[i].state == State::Paid {
                continue;
            }
            let id = self.goals[i].id.clone();
            let givers: std::vec::Vec<(usize, i128)> =
                self.goals[i].given.iter().map(|(p, a)| (*p, *a)).collect();
            for (p, amount) in givers {
                let who = PEOPLE[p];
                let before = self.g.w.balance(self.goals[i].asset, &self.g.w.addr(who));
                if self.g.send_back(&id, who).is_err() {
                    self.g.take(who, &id, amount).unwrap();
                }
                assert_eq!(
                    self.g.w.balance(self.goals[i].asset, &self.g.w.addr(who)),
                    before + amount
                );
                self.unbooked(i, p, amount);
            }
        }
        self.check();
        assert_eq!(
            (
                self.g.w.balance(USDC, &self.g.at),
                self.g.w.balance(XLM, &self.g.at)
            ),
            (0, 0)
        );
    }
}

#[test]
fn random_histories_keep_every_invariant() {
    let mut totals = [0_u32; 5];
    let seeds: u64 = if cfg!(feature = "asset-wasm") { 12 } else { 80 };
    for seed in 1..=seeds {
        let mut r = Rng(0x5EED_2026_1230_0000 ^ (seed * 0x9E37_79B9));
        let g = G::new(mode::USDC_ONLY);
        for who in PEOPLE {
            g.w.deposit(who, USDC, 100 * UNIT).unwrap();
        }
        g.w.supply("p", USDC, 250 * UNIT).unwrap();
        let mut run = Run {
            g,
            goals: std::vec::Vec::new(),
            frozen: std::vec::Vec::new(),
            paid: 0,
            sent: 0,
            vaulted: 0,
            vault_refused: 0,
            taken: 0,
        };
        for _ in 0..250 {
            run.step(&mut r);
            run.check();
        }
        run.drain();
        for (t, n) in totals.iter_mut().zip([
            run.paid,
            run.sent,
            run.vaulted,
            run.vault_refused,
            run.taken,
        ]) {
            *t += n;
        }
    }
    println!("paid, sent back, from a vault, refused by the vault, taken back: {totals:?}");
    assert!(totals.iter().all(|n| *n > 5), "{totals:?}");
}
