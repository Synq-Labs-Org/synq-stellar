#![no_std]
//! Friends collect towards a target by a date. Reached: it pays the payee fixed in the goal's id. Missed
//! or cancelled: everyone gets their own back. One contract holds many goals. No admin, upgrade, fee,
//! pause or price.
//!
//! All goals of one coin share this contract's balance of it. Should the coin's issuer claw some back,
//! the goals that pay or give back last are the ones that come up short.

use asset_common::{extend, extend_instance, get, put};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    xdr::ToXdr, Address, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

pub const MAX_MEMBERS: u32 = 16;
pub const MIN_TARGET: i128 = 10_000;
pub const MAX_GOAL_SECS: u64 = 365 * 86_400;
/// How long a full goal holds its money for the payee before a giver may take theirs back.
pub const COMMIT_SECS: u64 = 7 * 86_400;
pub const DECIMALS: u32 = 7;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    BadMembers = 1901,
    BadPayee = 1902,
    BadTarget = 1903,
    BadDeadline = 1904,
    BadDecimals = 1905,
    Exists = 1906,
    NoGoal = 1907,
    /// Paid or cancelled.
    NotOpen = 1908,
    DeadlinePassed = 1909,
    NotMember = 1910,
    BadAmount = 1911,
    OverTarget = 1912,
    TransferMismatch = 1913,
    /// Full and still held for the payee.
    Committed = 1914,
    /// More than this member gave.
    NotEnough = 1915,
    NotFull = 1916,
    /// Neither cancelled nor missed.
    NotMissed = 1917,
    Overflow = 1918,
}

/// Fixed for good: the goal's id is their hash.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Terms {
    pub creator: Address,
    /// Who may put money in, the creator included.
    pub members: Vec<Address>,
    pub token: Address,
    pub payee: Address,
    pub target: i128,
    pub deadline: u64,
    /// Hash of the title and note the app keeps.
    pub note_hash: BytesN<32>,
    pub salt: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum State {
    Open = 0,
    Paid = 1,
    Cancelled = 2,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Goal {
    pub terms: Terms,
    pub raised: i128,
    pub state: State,
    /// When the target was reached; 0 while it is not.
    pub full_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Goal(BytesN<32>),
    /// Removed at 0.
    Given(BytesN<32>, Address),
}

#[contractevent]
pub struct Created {
    #[topic]
    pub id: BytesN<32>,
    #[topic]
    pub member: Address,
    /// The target.
    pub amount: i128,
}

#[contractevent]
pub struct Gave {
    #[topic]
    pub id: BytesN<32>,
    #[topic]
    pub member: Address,
    pub amount: i128,
}

#[contractevent]
pub struct TookBack {
    #[topic]
    pub id: BytesN<32>,
    #[topic]
    pub member: Address,
    pub amount: i128,
}

#[contractevent]
pub struct PaidOut {
    #[topic]
    pub id: BytesN<32>,
    /// The payee.
    #[topic]
    pub member: Address,
    pub amount: i128,
}

#[contractevent]
pub struct SentBack {
    #[topic]
    pub id: BytesN<32>,
    #[topic]
    pub member: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Cancelled {
    #[topic]
    pub id: BytesN<32>,
    /// The creator.
    #[topic]
    pub member: Address,
    /// What was in it.
    pub amount: i128,
}

#[contract]
pub struct GoalVault;

#[contractimpl]
impl GoalVault {
    /// Moves no money.
    pub fn create(env: Env, terms: Terms) -> BytesN<32> {
        terms.creator.require_auth();
        check_terms(&env, &terms);
        let id = id(&env, &terms);
        let key = Key::Goal(id.clone());
        if get::<_, Goal>(&env, &key).is_some() {
            fail(&env, Error::Exists);
        }
        if token::Client::new(&env, &terms.token).decimals() != DECIMALS {
            fail(&env, Error::BadDecimals);
        }
        let event = Created {
            id: id.clone(),
            member: terms.creator.clone(),
            amount: terms.target,
        };
        put(
            &env,
            &key,
            &Goal {
                terms,
                raised: 0,
                state: State::Open,
                full_at: 0,
            },
        );
        event.publish(&env);
        id
    }

    pub fn give(env: Env, member: Address, id: BytesN<32>, amount: i128) {
        member.require_auth();
        let goal = load(&env, &id);
        check_give(&env, &goal, &member, amount);
        let token = goal.terms.token.clone();
        record(&env, goal, &id, &member, amount);
        pull(&env, &token, &member, amount);
    }

    /// `give`, with the member first redeeming `shares` of their own from `vault` into their own
    /// account. `min_first` and `min_second` are the vault's two minimums, in its coin order. What the
    /// goal does not take stays with the member. The vault is whatever address the member signs.
    #[allow(clippy::too_many_arguments)]
    pub fn give_from_vault(
        env: Env,
        member: Address,
        id: BytesN<32>,
        amount: i128,
        vault: Address,
        shares: i128,
        min_first: i128,
        min_second: i128,
        op_id: BytesN<32>,
    ) {
        member.require_auth();
        let goal = load(&env, &id);
        check_give(&env, &goal, &member, amount);
        let token = goal.terms.token.clone();
        record(&env, goal, &id, &member, amount);
        // Any failure from here on undoes the record and the redemption with it.
        let forfeit: Vec<Val> = Vec::new(&env);
        env.invoke_contract::<Val>(
            &vault,
            &Symbol::new(&env, "redeem_in_kind"),
            soroban_sdk::vec![
                &env,
                member.into_val(&env),
                shares.into_val(&env),
                min_first.into_val(&env),
                min_second.into_val(&env),
                forfeit.into_val(&env),
                op_id.into_val(&env),
            ],
        );
        pull(&env, &token, &member, amount);
    }

    /// A giver takes back some or all of their own, unless the money is committed to the payee.
    pub fn take_back(env: Env, member: Address, id: BytesN<32>, amount: i128) {
        member.require_auth();
        let goal = load(&env, &id);
        if goal.state == State::Paid {
            fail(&env, Error::NotOpen);
        }
        // Full, and the seven days not over: the last second of them still belongs to the payee.
        if goal.state == State::Open
            && goal.raised == goal.terms.target
            && env.ledger().timestamp() <= add_time(&env, goal.full_at, COMMIT_SECS)
        {
            fail(&env, Error::Committed);
        }
        if amount <= 0 {
            fail(&env, Error::BadAmount);
        }
        if amount > given_of(&env, &id, &member) {
            fail(&env, Error::NotEnough);
        }
        give_back(&env, goal, &id, &member, amount);
        TookBack { id, member, amount }.publish(&env);
    }

    /// Pays a full goal. Anyone may call; the money can only go to the payee.
    pub fn pay(env: Env, id: BytesN<32>) {
        let mut goal = load(&env, &id);
        if goal.state != State::Open {
            fail(&env, Error::NotOpen);
        }
        if goal.raised != goal.terms.target {
            fail(&env, Error::NotFull);
        }
        goal.state = State::Paid;
        put(&env, &Key::Goal(id.clone()), &goal);
        let Terms {
            token,
            payee,
            target,
            ..
        } = goal.terms;
        push(&env, &token, &payee, target);
        PaidOut {
            id,
            member: payee,
            amount: target,
        }
        .publish(&env);
    }

    /// Returns all a member gave to a missed or cancelled goal. Anyone may call; the money can only go
    /// to that member.
    pub fn send_back(env: Env, id: BytesN<32>, member: Address) {
        let goal = load(&env, &id);
        let missed =
            env.ledger().timestamp() > goal.terms.deadline && goal.raised < goal.terms.target;
        match goal.state {
            State::Paid => fail(&env, Error::NotOpen),
            State::Open if !missed => fail(&env, Error::NotMissed),
            _ => {}
        }
        let amount = given_of(&env, &id, &member);
        if amount == 0 {
            fail(&env, Error::NotEnough);
        }
        give_back(&env, goal, &id, &member, amount);
        SentBack { id, member, amount }.publish(&env);
    }

    /// The creator ends a goal that has not paid. Every giver can then have their own back.
    pub fn cancel(env: Env, id: BytesN<32>) {
        let mut goal = load(&env, &id);
        goal.terms.creator.require_auth();
        if goal.state != State::Open {
            fail(&env, Error::NotOpen);
        }
        goal.state = State::Cancelled;
        put(&env, &Key::Goal(id.clone()), &goal);
        Cancelled {
            id,
            member: goal.terms.creator,
            amount: goal.raised,
        }
        .publish(&env);
    }

    pub fn keep_alive(env: Env, id: BytesN<32>) {
        let goal = load(&env, &id);
        extend(&env, &Key::Goal(id.clone()));
        for member in goal.terms.members.iter() {
            extend(&env, &Key::Given(id.clone(), member));
        }
        extend_instance(&env);
    }

    pub fn goal(env: Env, id: BytesN<32>) -> Option<Goal> {
        get(&env, &Key::Goal(id))
    }

    pub fn given(env: Env, id: BytesN<32>, member: Address) -> i128 {
        given_of(&env, &id, &member)
    }

    pub fn id_of(env: Env, terms: Terms) -> BytesN<32> {
        id(&env, &terms)
    }
}

fn fail(env: &Env, error: Error) -> ! {
    panic_with_error!(env, error)
}

/// SHA-256 of the XDR of `(this contract, terms)`.
fn id(env: &Env, terms: &Terms) -> BytesN<32> {
    let bytes = (env.current_contract_address(), terms.clone()).to_xdr(env);
    env.crypto().sha256(&bytes).to_bytes()
}

fn check_terms(env: &Env, terms: &Terms) {
    let count = terms.members.len();
    if count == 0 || count > MAX_MEMBERS || !terms.members.contains(&terms.creator) {
        fail(env, Error::BadMembers);
    }
    for (i, member) in terms.members.iter().enumerate() {
        if terms.members.first_index_of(&member) != Some(i as u32) {
            fail(env, Error::BadMembers);
        }
    }
    // Money sent to this contract or to the coin's own contract could never leave.
    if terms.payee == env.current_contract_address() || terms.payee == terms.token {
        fail(env, Error::BadPayee);
    }
    if terms.target < MIN_TARGET {
        fail(env, Error::BadTarget);
    }
    let now = env.ledger().timestamp();
    if terms.deadline <= now || terms.deadline - now > MAX_GOAL_SECS {
        fail(env, Error::BadDeadline);
    }
}

fn load(env: &Env, id: &BytesN<32>) -> Goal {
    match get(env, &Key::Goal(id.clone())) {
        Some(goal) => goal,
        None => fail(env, Error::NoGoal),
    }
}

fn given_of(env: &Env, id: &BytesN<32>, member: &Address) -> i128 {
    get(env, &Key::Given(id.clone(), member.clone())).unwrap_or(0)
}

fn add(env: &Env, a: i128, b: i128) -> i128 {
    a.checked_add(b)
        .unwrap_or_else(|| fail(env, Error::Overflow))
}

fn sub(env: &Env, a: i128, b: i128) -> i128 {
    a.checked_sub(b)
        .unwrap_or_else(|| fail(env, Error::Overflow))
}

fn add_time(env: &Env, a: u64, b: u64) -> u64 {
    a.checked_add(b)
        .unwrap_or_else(|| fail(env, Error::Overflow))
}

fn check_give(env: &Env, goal: &Goal, member: &Address, amount: i128) {
    if goal.state != State::Open {
        fail(env, Error::NotOpen);
    }
    if env.ledger().timestamp() > goal.terms.deadline {
        fail(env, Error::DeadlinePassed);
    }
    if !goal.terms.members.contains(member) {
        fail(env, Error::NotMember);
    }
    if amount <= 0 {
        fail(env, Error::BadAmount);
    }
    if amount > sub(env, goal.terms.target, goal.raised) {
        fail(env, Error::OverTarget);
    }
}

fn record(env: &Env, mut goal: Goal, id: &BytesN<32>, member: &Address, amount: i128) {
    goal.raised = add(env, goal.raised, amount);
    if goal.raised == goal.terms.target {
        goal.full_at = env.ledger().timestamp();
    }
    let given = add(env, given_of(env, id, member), amount);
    put(env, &Key::Given(id.clone(), member.clone()), &given);
    put(env, &Key::Goal(id.clone()), &goal);
    Gave {
        id: id.clone(),
        member: member.clone(),
        amount,
    }
    .publish(env);
}

/// Books `amount` out of a member's part and sends it to that member.
fn give_back(env: &Env, mut goal: Goal, id: &BytesN<32>, member: &Address, amount: i128) {
    let left = sub(env, given_of(env, id, member), amount);
    let key = Key::Given(id.clone(), member.clone());
    if left == 0 {
        env.storage().persistent().remove(&key);
    } else {
        put(env, &key, &left);
    }
    goal.raised = sub(env, goal.raised, amount);
    goal.full_at = 0;
    put(env, &Key::Goal(id.clone()), &goal);
    push(env, &goal.terms.token, member, amount);
}

/// Takes exactly `amount` from a member, measured on this contract's balance.
fn pull(env: &Env, token: &Address, from: &Address, amount: i128) {
    let client = token::Client::new(env, token);
    let here = env.current_contract_address();
    let before = client.balance(&here);
    client.transfer(from, &here, &amount);
    if sub(env, client.balance(&here), before) != amount {
        fail(env, Error::TransferMismatch);
    }
}

/// Sends exactly `amount`, measured on this contract's balance.
fn push(env: &Env, token: &Address, to: &Address, amount: i128) {
    let client = token::Client::new(env, token);
    let here = env.current_contract_address();
    let before = client.balance(&here);
    client.transfer(&here, to, &amount);
    if sub(env, before, client.balance(&here)) != amount {
        fail(env, Error::TransferMismatch);
    }
}
