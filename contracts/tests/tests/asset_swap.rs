//! contracts/asset-swap against stand-in pools.
//!
//! LOCAL_UNIT: the swap contract, two Stellar Asset Contracts and hand-written pools in the local host.
//! None of the pools is the deployed Aquarius code (see upstream_asset_swap.rs for that). Every swap under
//! test is authorised by an explicit tree (`mock_auths`), never by a blanket mock; no signature is checked.
//!
//! `cargo test -p sync-tests --test asset_swap`
//! `SWAP_WASM=<release wasm>` runs the same tests against the built contract.

use soroban_sdk::testutils::storage::Persistent as _;
use soroban_sdk::testutils::{
    Address as _, Events as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke,
};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contractimpl, contracttype, map, symbol_short, vec, Address, Bytes, BytesN,
    ContractExecutable, ContractExecutableRef, Env, Event as _, Executable, IntoVal, InvokeError,
    String, Symbol, Val, Vec,
};
use sync_asset_swap::{AssetSwap, AssetSwapClient, Config, Error, Receipt, Swapped};

const UNIT: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const CAP0: i128 = UNIT;
const CAP1: i128 = 5 * UNIT;
const IN: i128 = 100 * UNIT;
const OUT: i128 = 200 * UNIT;
const MIN: i128 = 199 * UNIT;
const MAX: i128 = 201 * UNIT;
const FEE: i128 = UNIT / 4;
const MEMBER_HAS: i128 = 1_000 * UNIT;
const POOL_HAS: i128 = 10_000 * UNIT;

// ------------------------------------------------------------------ stand-in pool

/// Pulls the input it was authorised for and pays `pay`.
const HONEST: u32 = 0;
/// Pulls the input twice.
const PULL_TWICE: u32 = 1;
/// Tries to call the swap contract again, then behaves honestly.
const REENTER: u32 = 2;
/// Tries `extra` as an additional transfer, then behaves honestly; the attempt must fail the swap.
const GRAB: u32 = 3;
/// Tries `extra`, notes whether it was refused, and behaves honestly.
const PROBE: u32 = 4;
/// Grants itself an allowance in the swap contract's name.
const APPROVE: u32 = 5;
const PANIC: u32 = 6;

#[contracttype]
#[derive(Clone)]
pub struct Plan {
    pub mode: u32,
    pub tokens: Vec<Address>,
    /// Input to pull; the whole amount when negative.
    pub pull: i128,
    pub pay: i128,
    /// Input handed back after pulling.
    pub refund: i128,
    /// What `swap` claims to have paid.
    pub claim: u128,
    /// For `GRAB` and `PROBE`: transfers (token, from, to, amount) to attempt.
    pub grab: Vec<(Address, Address, Address, i128)>,
    /// For `REENTER`: the arguments of the call to repeat.
    pub again: Vec<Val>,
}

#[contracttype]
enum PoolKey {
    Plan,
    Refused,
}

#[contract]
pub struct StandInPool;

#[contractimpl]
impl StandInPool {
    pub fn set(env: Env, plan: Plan) {
        env.storage().instance().set(&PoolKey::Plan, &plan);
    }

    /// Whether the extra call the pool attempted was refused.
    pub fn refused(env: Env) -> bool {
        env.storage().instance().has(&PoolKey::Refused)
    }

    pub fn swap(
        env: Env,
        user: Address,
        in_idx: u32,
        out_idx: u32,
        in_amount: u128,
        _out_min: u128,
    ) -> u128 {
        let plan: Plan = env.storage().instance().get(&PoolKey::Plan).unwrap();
        let me = env.current_contract_address();
        let input = TokenClient::new(&env, &plan.tokens.get_unchecked(in_idx));
        let output = TokenClient::new(&env, &plan.tokens.get_unchecked(out_idx));
        match plan.mode {
            PANIC => panic!("pool down"),
            APPROVE => input.approve(&user, &me, &1, &(env.ledger().sequence() + 100)),
            REENTER => {
                let again = env.try_invoke_contract::<Val, InvokeError>(
                    &user,
                    &symbol_short!("swap"),
                    plan.again.clone(),
                );
                if again.is_err() {
                    env.storage().instance().set(&PoolKey::Refused, &true);
                }
            }
            GRAB => {
                for (token, from, to, amount) in plan.grab.iter() {
                    TokenClient::new(&env, &token).transfer(&from, &to, &amount);
                }
            }
            PROBE => {
                for (token, from, to, amount) in plan.grab.iter() {
                    let token = TokenClient::new(&env, &token);
                    if token.try_transfer(&from, &to, &amount).is_err() {
                        env.storage().instance().set(&PoolKey::Refused, &true);
                    }
                }
            }
            _ => {}
        }
        let amount = if plan.pull < 0 {
            in_amount as i128
        } else {
            plan.pull
        };
        if amount > 0 {
            input.transfer(&user, &me, &amount);
        }
        if plan.mode == PULL_TWICE {
            input.transfer(&user, &me, &amount);
        }
        if plan.refund > 0 {
            input.transfer(&me, &user, &plan.refund);
        }
        if plan.pay > 0 {
            output.transfer(&me, &user, &plan.pay);
        }
        plan.claim
    }
}

/// Trades honestly and answers with something that is not an amount.
#[contract]
pub struct WordyPool;

#[contractimpl]
impl WordyPool {
    pub fn set(env: Env, plan: Plan) {
        env.storage().instance().set(&PoolKey::Plan, &plan);
    }

    pub fn swap(
        env: Env,
        user: Address,
        in_idx: u32,
        out_idx: u32,
        in_amount: u128,
        _out_min: u128,
    ) -> String {
        let plan: Plan = env.storage().instance().get(&PoolKey::Plan).unwrap();
        let me = env.current_contract_address();
        TokenClient::new(&env, &plan.tokens.get_unchecked(in_idx)).transfer(
            &user,
            &me,
            &(in_amount as i128),
        );
        TokenClient::new(&env, &plan.tokens.get_unchecked(out_idx)).transfer(&me, &user, &plan.pay);
        String::from_str(&env, "done")
    }
}

/// Owns an executable reference, as the deployed pool's code owner does.
#[contract]
pub struct CodeOwner;

#[contractimpl]
impl CodeOwner {
    pub fn point(env: Env, hash: BytesN<32>) {
        env.executable_refs()
            .set(&String::from_str(&env, "pool"), &hash);
    }

    pub fn deploy(env: Env) -> Address {
        env.deployer()
            .with_current_contract(BytesN::from_array(&env, &[1; 32]))
            .deploy_contract(
                ContractExecutable::ExternalRef(ContractExecutableRef {
                    owner: env.current_contract_address(),
                    tag: String::from_str(&env, "pool"),
                }),
                (),
            )
    }
}

// ------------------------------------------------------------------ world

#[derive(Clone)]
struct Args {
    member: Address,
    recipient: Address,
    request: BytesN<32>,
    in_idx: u32,
    out_idx: u32,
    exact_in: i128,
    min_out: i128,
    max_out: i128,
    expiry: u64,
    fee_idx: u32,
    fee: i128,
}

struct W {
    env: Env,
    swap: Address,
    pool: Address,
    tokens: [Address; 2],
    fee_to: Address,
    member: Address,
}

/// The swap contract's own error, or `None` for a failure of anything else (a token, the authorisation).
fn own(e: soroban_sdk::Error) -> Option<Error> {
    use Error::*;
    [
        InvalidRoute,
        Expired,
        ExpiryTooFar,
        BadAmount,
        FeeTooHigh,
        Used,
        BadParty,
        BadRecipient,
        BelowMinOutput,
        AboveMaxOutput,
        PoolCallFailed,
        AccountingMismatch,
        CodeMismatch,
        BadConfig,
        NotInitialized,
    ]
    .into_iter()
    .find(|x| soroban_sdk::Error::from(*x) == e)
}

fn code_of(a: &Address) -> BytesN<32> {
    match a.executable() {
        Some(Executable::Wasm(h)) => h,
        other => panic!("{other:?}"),
    }
}

fn asset(env: &Env) -> Address {
    let token = env.register_stellar_asset_contract_v2(Address::generate(env));
    token.issuer().set_flag(IssuerFlags::RevocableFlag);
    token.address()
}

fn register_swap(
    env: &Env,
    args: (
        Address,
        Address,
        Address,
        BytesN<32>,
        Address,
        soroban_sdk::Map<Address, i128>,
    ),
) -> Address {
    match std::env::var("SWAP_WASM") {
        Ok(path) => env.register(std::fs::read(path).unwrap().as_slice(), args),
        Err(_) => env.register(AssetSwap, args),
    }
}

impl W {
    fn new() -> Self {
        let env = Env::default();
        env.ledger().set_timestamp(NOW);
        env.ledger().set_sequence_number(1_000);
        let pool = env.register(StandInPool, ());
        Self::with_pool(env, pool)
    }

    fn with_pool(env: Env, pool: Address) -> Self {
        env.ledger().set_timestamp(NOW);
        let tokens = [asset(&env), asset(&env)];
        let fee_to = Address::generate(&env);
        let member = Address::generate(&env);
        let caps = map![&env, (tokens[0].clone(), CAP0), (tokens[1].clone(), CAP1)];
        let swap = register_swap(
            &env,
            (
                pool.clone(),
                tokens[0].clone(),
                tokens[1].clone(),
                code_of(&pool),
                fee_to.clone(),
                caps,
            ),
        );
        let w = W {
            env,
            swap,
            pool,
            tokens,
            fee_to,
            member,
        };
        for t in 0..2 {
            w.mint(t, &w.member, MEMBER_HAS);
            w.mint(t, &w.pool, POOL_HAS);
        }
        w
    }

    fn mint(&self, t: usize, to: &Address, amount: i128) {
        self.env.mock_all_auths();
        StellarAssetClient::new(&self.env, &self.tokens[t]).mint(to, &amount);
        self.env.set_auths(&[]);
    }

    fn bal(&self, t: usize, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.tokens[t]).balance(who)
    }

    fn client(&self) -> AssetSwapClient<'_> {
        AssetSwapClient::new(&self.env, &self.swap)
    }

    fn plan(&self) -> Plan {
        Plan {
            mode: HONEST,
            tokens: vec![&self.env, self.tokens[0].clone(), self.tokens[1].clone()],
            pull: -1,
            pay: OUT,
            refund: 0,
            claim: OUT as u128,
            grab: vec![&self.env],
            again: vec![&self.env],
        }
    }

    fn set(&self, change: impl FnOnce(&mut Plan)) {
        let mut plan = self.plan();
        change(&mut plan);
        StandInPoolClient::new(&self.env, &self.pool).set(&plan);
    }

    fn refused(&self) -> bool {
        StandInPoolClient::new(&self.env, &self.pool).refused()
    }

    /// Token `from` in, fee in token `fee_idx`, to the member itself.
    fn args(&self, from: u32, fee_idx: u32) -> Args {
        Args {
            member: self.member.clone(),
            recipient: self.member.clone(),
            request: BytesN::from_array(&self.env, &[7; 32]),
            in_idx: from,
            out_idx: 1 - from,
            exact_in: IN,
            min_out: MIN,
            max_out: MAX,
            expiry: NOW + 60,
            fee_idx,
            fee: FEE,
        }
    }

    fn values(&self, a: &Args) -> Vec<Val> {
        let e = &self.env;
        vec![
            e,
            a.member.into_val(e),
            a.recipient.into_val(e),
            a.request.into_val(e),
            a.in_idx.into_val(e),
            a.out_idx.into_val(e),
            a.exact_in.into_val(e),
            a.min_out.into_val(e),
            a.max_out.into_val(e),
            a.expiry.into_val(e),
            a.fee_idx.into_val(e),
            a.fee.into_val(e),
        ]
    }

    /// Makes `signer` authorise exactly this call and the two transfers it names.
    fn sign(&self, signer: &Address, a: &Args) {
        let e = &self.env;
        let token = |i: u32| self.tokens[(i as usize).min(1)].clone();
        let input = token(a.in_idx);
        let fee_token = token(a.fee_idx);
        let take = MockAuthInvoke {
            contract: &input,
            fn_name: "transfer",
            args: (&a.member, &self.swap, a.exact_in).into_val(e),
            sub_invokes: &[],
        };
        let pay = MockAuthInvoke {
            contract: &fee_token,
            fn_name: "transfer",
            args: (&a.member, &self.fee_to, a.fee).into_val(e),
            sub_invokes: &[],
        };
        let both = [take.clone(), pay];
        e.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.swap,
                fn_name: "swap",
                args: self.values(a),
                sub_invokes: if a.fee > 0 { &both } else { &both[..1] },
            },
        }]);
    }

    /// Calls with whatever authorisation is currently set.
    fn send(&self, a: &Args) -> Result<i128, Option<Error>> {
        let r = self.client().try_swap(
            &a.member,
            &a.recipient,
            &a.request,
            &a.in_idx,
            &a.out_idx,
            &a.exact_in,
            &a.min_out,
            &a.max_out,
            &a.expiry,
            &a.fee_idx,
            &a.fee,
        );
        match r {
            Ok(Ok(out)) => Ok(out),
            Err(Ok(e)) => Err(own(e)),
            Err(Err(_)) => Err(None),
            Ok(Err(e)) => panic!("{e:?}"),
        }
    }

    fn go(&self, a: &Args) -> Result<i128, Option<Error>> {
        self.sign(&a.member, a);
        self.send(a)
    }

    /// Every balance that a swap could touch.
    fn books(&self, a: &Args) -> std::vec::Vec<i128> {
        [
            &a.member,
            &a.recipient,
            &self.swap,
            &self.pool,
            &self.fee_to,
        ]
        .iter()
        .flat_map(|who| [self.bal(0, who), self.bal(1, who)])
        .collect()
    }

    /// The call fails with `expected` (`None`: not this contract's error), nothing moves, no receipt is left
    /// and nothing is published.
    fn refuse(&self, a: &Args, expected: Option<Error>) {
        let before = self.books(a);
        let had = self.client().receipt(&a.member, &a.request);
        assert_eq!(self.go(a), Err(expected));
        assert!(self.env.events().all().events().is_empty());
        assert_eq!(self.books(a), before);
        assert_eq!(self.client().receipt(&a.member, &a.request), had);
    }

    /// The call succeeds and every balance changes by exactly what was signed and delivered.
    fn settle(&self, a: &Args, delivered: i128) {
        let holders = [
            a.member.clone(),
            a.recipient.clone(),
            self.swap.clone(),
            self.pool.clone(),
            self.fee_to.clone(),
        ];
        let mut expected: std::vec::Vec<[i128; 2]> = holders
            .iter()
            .map(|who| [self.bal(0, who), self.bal(1, who)])
            .collect();
        let mut change = |who: &Address, token: u32, by: i128| {
            for (i, holder) in holders.iter().enumerate() {
                if holder == who {
                    expected[i][token as usize] += by;
                }
            }
        };
        change(&a.member, a.in_idx, -a.exact_in);
        change(&a.member, a.fee_idx, -a.fee);
        change(&self.fee_to, a.fee_idx, a.fee);
        change(&self.pool, a.in_idx, a.exact_in);
        change(&self.pool, a.out_idx, -delivered);
        change(&a.recipient, a.out_idx, delivered);
        // A holder listed twice (member as recipient) was credited in both rows.
        assert_eq!(self.go(a), Ok(delivered));
        let event = Swapped {
            member: a.member.clone(),
            id: a.request.clone(),
            recipient: a.recipient.clone(),
            token_in: self.tokens[a.in_idx as usize].clone(),
            token_out: self.tokens[a.out_idx as usize].clone(),
            in_idx: a.in_idx,
            out_idx: a.out_idx,
            exact_in: a.exact_in,
            min_out: a.min_out,
            max_out: a.max_out,
            expiry: a.expiry,
            amount_out: delivered,
            fee_token: self.tokens[a.fee_idx as usize].clone(),
            fee: a.fee,
            fee_to: self.fee_to.clone(),
        };
        assert_eq!(
            self.env.events().all().filter_by_contract(&self.swap),
            [event.to_xdr(&self.env, &self.swap)]
        );
        let got: std::vec::Vec<[i128; 2]> = holders
            .iter()
            .map(|who| [self.bal(0, who), self.bal(1, who)])
            .collect();
        assert_eq!(got, expected);
        assert_eq!(
            self.client().receipt(&a.member, &a.request),
            Some(Receipt {
                request: self.hash(a),
                ledger: self.env.ledger().sequence(),
                amount_out: delivered,
            })
        );
    }

    fn hash(&self, a: &Args) -> BytesN<32> {
        let mut all: Vec<Val> = vec![&self.env, symbol_short!("swap").into_val(&self.env)];
        all.append(&self.values(a));
        self.env.crypto().sha256(&all.to_xdr(&self.env)).into()
    }
}

// ------------------------------------------------------------------ swaps that work

#[test]
fn swaps_both_ways_with_the_fee_in_either_token() {
    for from in 0..2 {
        for fee_idx in 0..2 {
            let w = W::new();
            w.set(|_| {});
            w.settle(&w.args(from, fee_idx), OUT);
        }
    }
}

#[test]
fn the_member_authorises_the_call_and_exactly_two_transfers() {
    let w = W::new();
    w.set(|_| {});
    let a = w.args(0, 1);
    assert_eq!(w.go(&a), Ok(OUT));
    let auths = w.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, a.member);
    assert_eq!(auths[0].1.sub_invocations.len(), 2);
}

#[test]
fn a_fee_of_zero_takes_nothing() {
    for fee_idx in 0..2 {
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(0, fee_idx);
        a.fee = 0;
        w.settle(&a, OUT);
        assert_eq!(w.bal(fee_idx as usize, &w.fee_to), 0);
        // Only the input transfer was authorised.
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(0, fee_idx);
        a.fee = 0;
        assert_eq!(w.go(&a), Ok(OUT));
        assert_eq!(w.env.auths()[0].1.sub_invocations.len(), 1);
    }
}

#[test]
fn the_bounds_and_the_expiry_are_inclusive() {
    for (min, max) in [(OUT, OUT), (1, OUT), (OUT, i128::MAX)] {
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(1, 0);
        a.min_out = min;
        a.max_out = max;
        w.settle(&a, OUT);
    }
    for expiry in [NOW, NOW + 300] {
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(1, 0);
        a.expiry = expiry;
        a.fee = CAP0;
        w.settle(&a, OUT);
    }
}

#[test]
fn another_recipient_and_the_fee_recipient_as_recipient_get_exactly_the_output() {
    for fee_idx in 0..2 {
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(0, fee_idx);
        a.recipient = Address::generate(&w.env);
        w.settle(&a, OUT);

        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(0, fee_idx);
        a.recipient = w.fee_to.clone();
        w.settle(&a, OUT);
    }
}

#[test]
fn donated_balances_are_neither_spent_nor_paid_out() {
    for from in 0..2 {
        let w = W::new();
        w.set(|_| {});
        w.mint(0, &w.swap.clone(), 123);
        w.mint(1, &w.swap.clone(), 456 * UNIT);
        w.settle(&w.args(from, from), OUT);
        assert_eq!((w.bal(0, &w.swap), w.bal(1, &w.swap)), (123, 456 * UNIT));
    }
}

#[test]
fn donated_output_does_not_make_up_a_shortfall() {
    let w = W::new();
    w.mint(1, &w.swap.clone(), OUT);
    w.set(|p| p.pay = MIN - 1);
    w.refuse(&w.args(0, 0), Some(Error::BelowMinOutput));
    w.set(|p| p.pull = 0);
    w.mint(0, &w.swap.clone(), IN);
    w.refuse(&w.args(0, 0), Some(Error::AccountingMismatch));
}

// ------------------------------------------------------------------ refusals

#[test]
fn refuses_every_other_pair_of_indices() {
    let w = W::new();
    w.set(|_| {});
    for (i, o) in [(0, 0), (1, 1), (0, 2), (2, 0), (2, 1), (u32::MAX, 0)] {
        let mut a = w.args(0, 0);
        a.in_idx = i;
        a.out_idx = o;
        w.refuse(&a, Some(Error::InvalidRoute));
    }
    let mut a = w.args(0, 0);
    a.fee_idx = 2;
    w.refuse(&a, Some(Error::InvalidRoute));
}

#[test]
fn refuses_bad_amounts() {
    let w = W::new();
    w.set(|_| {});
    let with = |change: fn(&mut Args)| {
        let mut a = w.args(0, 0);
        change(&mut a);
        a
    };
    for a in [
        with(|a| a.exact_in = 0),
        with(|a| a.exact_in = -1),
        with(|a| a.exact_in = i128::MIN),
        with(|a| a.min_out = 0),
        with(|a| a.min_out = -1),
        with(|a| a.max_out = 0),
        with(|a| a.max_out = -1),
        with(|a| a.max_out = a.min_out - 1),
        with(|a| a.fee = -1),
    ] {
        w.refuse(&a, Some(Error::BadAmount));
    }
}

#[test]
fn refuses_a_fee_above_the_limit_of_its_token() {
    let w = W::new();
    w.set(|_| {});
    for (fee_idx, cap) in [(0, CAP0), (1, CAP1)] {
        let mut a = w.args(0, fee_idx);
        a.fee = cap + 1;
        w.refuse(&a, Some(Error::FeeTooHigh));
    }
    let mut a = w.args(0, 1);
    a.fee = CAP1;
    w.settle(&a, OUT);
}

#[test]
fn refuses_an_expired_or_too_distant_expiry() {
    let w = W::new();
    w.set(|_| {});
    for (expiry, error) in [
        (NOW - 1, Error::Expired),
        (0, Error::Expired),
        (NOW + 301, Error::ExpiryTooFar),
        (u64::MAX, Error::ExpiryTooFar),
    ] {
        let mut a = w.args(0, 0);
        a.expiry = expiry;
        w.refuse(&a, Some(error));
    }
}

#[test]
fn refuses_parties_that_would_keep_or_confuse_the_money() {
    let w = W::new();
    w.set(|_| {});
    for member in [&w.swap, &w.pool, &w.fee_to] {
        let mut a = w.args(0, 0);
        a.member = member.clone();
        let before = w.books(&a);
        // Refused before authorisation is asked for (a mock signature would replace the contract).
        assert_eq!(w.send(&a), Err(Some(Error::BadParty)));
        assert_eq!(w.books(&a), before);
    }
    for recipient in [&w.swap, &w.pool, &w.tokens[0], &w.tokens[1]] {
        let mut a = w.args(0, 0);
        a.recipient = recipient.clone();
        w.refuse(&a, Some(Error::BadRecipient));
    }
}

// ------------------------------------------------------------------ hostile pools

#[test]
fn a_pool_that_pays_too_little_too_much_or_nothing_is_refused() {
    let w = W::new();
    for (pay, error) in [
        (MIN - 1, Error::BelowMinOutput),
        (0, Error::BelowMinOutput),
        (MAX + 1, Error::AboveMaxOutput),
    ] {
        w.set(|p| p.pay = pay);
        w.refuse(&w.args(0, 0), Some(error));
    }
}

#[test]
fn what_the_pool_claims_is_ignored() {
    for claim in [0, 1, u128::MAX] {
        let w = W::new();
        w.set(|p| {
            p.pay = MIN;
            p.claim = claim;
        });
        w.settle(&w.args(0, 0), MIN);
        let w = W::new();
        w.set(|p| {
            p.pay = 0;
            p.claim = claim;
        });
        w.refuse(&w.args(0, 0), Some(Error::BelowMinOutput));
    }
}

#[test]
fn a_pool_that_answers_with_something_else_or_panics_is_refused() {
    let env = Env::default();
    let pool = env.register(WordyPool, ());
    let w = W::with_pool(env, pool);
    WordyPoolClient::new(&w.env, &w.pool).set(&w.plan());
    w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));

    let w = W::new();
    w.set(|p| p.mode = PANIC);
    w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));
}

#[test]
fn a_pool_that_takes_less_input_is_refused() {
    let w = W::new();
    // Nothing taken.
    w.set(|p| p.pull = 0);
    w.refuse(&w.args(0, 0), Some(Error::AccountingMismatch));
    // All taken and part handed back.
    w.set(|p| p.refund = 1);
    w.refuse(&w.args(0, 0), Some(Error::AccountingMismatch));
    // A smaller transfer is not the one the contract authorised.
    for pull in [IN - 1, IN + 1] {
        w.set(|p| p.pull = pull);
        w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));
    }
}

#[test]
fn the_contract_authorises_one_transfer_of_the_input_and_nothing_else() {
    let w = W::new();
    w.set(|p| p.mode = PULL_TWICE);
    w.mint(0, &w.swap.clone(), IN);
    w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));
    w.set(|p| p.mode = APPROVE);
    w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));
    // Donated output, which the pool would like to take back.
    w.mint(1, &w.swap.clone(), 5);
    let donated = vec![
        &w.env,
        (w.tokens[1].clone(), w.swap.clone(), w.pool.clone(), 5),
    ];
    w.set(|p| {
        p.mode = GRAB;
        p.grab = donated;
    });
    w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));
}

#[test]
fn a_pool_cannot_move_the_members_money() {
    // (token, to the pool or to the signed destination, amount). Both signed transfers are spent before
    // the pool runs, so repeating one finds no authorisation left.
    for (token, signed_destination, amount) in [
        (0, false, IN),
        (0, false, 1),
        (0, true, IN),
        (1, false, FEE),
        (1, true, FEE),
    ] {
        let w = W::new();
        let a = w.args(0, 1);
        let to = match (signed_destination, token) {
            (false, _) => w.pool.clone(),
            (true, 0) => w.swap.clone(),
            (true, _) => w.fee_to.clone(),
        };
        let grab = vec![
            &w.env,
            (w.tokens[token].clone(), w.member.clone(), to, amount),
        ];
        w.set(|p| {
            p.mode = GRAB;
            p.grab = grab.clone();
        });
        w.refuse(&a, Some(Error::PoolCallFailed));
        w.set(|p| {
            p.mode = PROBE;
            p.grab = grab;
        });
        w.settle(&a, OUT);
        assert!(w.refused());
    }
}

#[test]
fn a_pool_cannot_re_enter() {
    for same_request in [true, false] {
        let w = W::new();
        let a = w.args(0, 0);
        let mut again = a.clone();
        if !same_request {
            again.request = BytesN::from_array(&w.env, &[8; 32]);
        }
        let values = w.values(&again);
        w.set(|p| {
            p.mode = REENTER;
            p.again = values;
        });
        w.settle(&a, OUT);
        assert!(w.refused());
    }
}

// ------------------------------------------------------------------ signatures and replay

#[test]
fn another_signer_or_none_is_refused() {
    let w = W::new();
    w.set(|_| {});
    let a = w.args(0, 0);
    let before = w.books(&a);
    w.sign(&Address::generate(&w.env), &a);
    assert_eq!(w.send(&a), Err(None));
    w.env.set_auths(&[]);
    assert_eq!(w.send(&a), Err(None));
    assert_eq!(w.books(&a), before);
    assert_eq!(w.client().receipt(&a.member, &a.request), None);
}

#[test]
fn every_argument_is_covered_by_the_signature() {
    let w = W::new();
    w.set(|_| {});
    let signed = w.args(0, 0);
    let other = Address::generate(&w.env);
    w.mint(0, &other, MEMBER_HAS);
    let changes: [&dyn Fn(&mut Args); 11] = [
        &|a| a.member = other.clone(),
        &|a| a.recipient = other.clone(),
        &|a| a.request = BytesN::from_array(&w.env, &[9; 32]),
        &|a| {
            a.in_idx = 1;
            a.out_idx = 0
        },
        &|a| a.out_idx = 0,
        &|a| a.exact_in += 1,
        &|a| a.min_out -= 1,
        &|a| a.max_out += 1,
        &|a| a.expiry += 1,
        &|a| a.fee_idx = 1,
        &|a| a.fee += 1,
    ];
    for change in changes {
        let mut sent = signed.clone();
        change(&mut sent);
        let before = w.books(&sent);
        w.sign(&signed.member, &signed);
        // The authorisation fails before anything else is looked at.
        assert_eq!(w.send(&sent), Err(None));
        assert_eq!(w.books(&sent), before);
        assert_eq!(w.client().receipt(&sent.member, &sent.request), None);
    }
    w.settle(&signed, OUT);
}

#[test]
fn a_transfer_the_member_did_not_sign_is_refused() {
    let w = W::new();
    w.set(|_| {});
    let a = w.args(0, 1);
    let before = w.books(&a);
    // The call is signed, the fee transfer below it is not.
    let mut without_fee = a.clone();
    without_fee.fee = 0;
    w.sign(&a.member, &without_fee);
    assert_eq!(w.send(&a), Err(None));
    assert_eq!(w.books(&a), before);
}

#[test]
fn a_request_id_is_used_once_per_member() {
    let w = W::new();
    w.set(|_| {});
    let a = w.args(0, 0);
    w.settle(&a, OUT);
    w.refuse(&a, Some(Error::Used));
    // Other terms under the same id are still the same request.
    let mut b = w.args(1, 1);
    b.exact_in = 1;
    w.refuse(&b, Some(Error::Used));
    // A new id, and the same id of another member, are new requests.
    let mut c = a.clone();
    c.request = BytesN::from_array(&w.env, &[8; 32]);
    w.settle(&c, OUT);
    let mut d = a.clone();
    d.member = Address::generate(&w.env);
    d.recipient = d.member.clone();
    w.mint(0, &d.member, MEMBER_HAS);
    w.settle(&d, OUT);
}

#[test]
fn a_failed_swap_leaves_its_request_unused() {
    let w = W::new();
    w.set(|p| p.pay = 0);
    let a = w.args(0, 0);
    w.refuse(&a, Some(Error::BelowMinOutput));
    w.set(|_| {});
    w.settle(&a, OUT);
}

/// The test host restores an archived persistent entry by itself when a call reads it; the network does so
/// only for entries the transaction restores, and otherwise refuses the transaction. Either way the mark is
/// never read as absent. That rests on the entry being persistent, which is checked here.
#[test]
fn the_used_mark_is_persistent_and_still_refuses_after_it_lapses() {
    let w = W::new();
    w.env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = 100;
        l.min_temp_entry_ttl = 16;
        l.max_entry_ttl = 3_110_400;
    });
    w.set(|_| {});
    let mut a = w.args(0, 0);
    w.settle(&a, OUT);
    let key = w.env.as_contract(&w.swap, || {
        let key = (
            Symbol::new(&w.env, "Receipt"),
            a.member.clone(),
            a.request.clone(),
        );
        assert!(w.env.storage().persistent().has(&key));
        assert!(!w.env.storage().temporary().has(&key));
        key
    });
    let lives = w
        .env
        .as_contract(&w.swap, || w.env.storage().persistent().get_ttl(&key));
    w.env
        .ledger()
        .set_sequence_number(w.env.ledger().sequence() + lives + 1_000);
    a.expiry = w.env.ledger().timestamp() + 60;
    assert_eq!(w.go(&a), Err(Some(Error::Used)));
    assert_eq!(
        w.client()
            .receipt(&a.member, &a.request)
            .unwrap()
            .amount_out,
        OUT
    );
}

// ------------------------------------------------------------------ fee

#[test]
fn a_member_short_of_the_fee_swaps_nothing() {
    for (from, fee_idx) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(from, fee_idx);
        a.member = Address::generate(&w.env);
        a.recipient = a.member.clone();
        // Exactly the input. With the fee in the output token the proceeds would cover it, and must not.
        w.mint(from as usize, &a.member, IN);
        w.refuse(&a, None);
    }
}

#[test]
fn a_fee_recipient_that_cannot_receive_stops_the_swap() {
    for fee_idx in 0..2 {
        let w = W::new();
        w.set(|_| {});
        w.env.mock_all_auths();
        StellarAssetClient::new(&w.env, &w.tokens[fee_idx]).set_authorized(&w.fee_to, &false);
        w.env.set_auths(&[]);
        w.refuse(&w.args(0, fee_idx as u32), None);
    }
}

#[test]
fn a_recipient_that_cannot_receive_reverts_the_fee_too() {
    let w = W::new();
    w.set(|_| {});
    let mut a = w.args(0, 0);
    a.recipient = Address::generate(&w.env);
    w.env.mock_all_auths();
    StellarAssetClient::new(&w.env, &w.tokens[1]).set_authorized(&a.recipient, &false);
    w.env.set_auths(&[]);
    w.refuse(&a, None);
}

// ------------------------------------------------------------------ construction and pool code

/// A contract with no functions, distinct for each `mark`.
fn empty_wasm(env: &Env, mark: u8) -> BytesN<32> {
    let mut wasm = std::vec![0, b'a', b's', b'm', 1, 0, 0, 0];
    let mut section = |name: &str, body: &[u8]| {
        wasm.push(0);
        wasm.push((1 + name.len() + body.len()) as u8);
        wasm.push(name.len() as u8);
        wasm.extend_from_slice(name.as_bytes());
        wasm.extend_from_slice(body);
    };
    let mut meta = std::vec![0, 0, 0, 0];
    meta.extend_from_slice(&env.ledger().get().protocol_version.to_be_bytes());
    meta.extend_from_slice(&[0; 4]);
    section("contractenvmetav0", &meta);
    section("mark", &[mark]);
    env.deployer()
        .upload_contract_wasm(Bytes::from_slice(env, &wasm))
}

#[test]
fn the_constructor_fixes_the_configuration_and_refuses_a_bad_one() {
    let w = W::new();
    let e = &w.env;
    let [t0, t1] = w.tokens.clone();
    let code = code_of(&w.pool);
    let caps = map![e, (t0.clone(), CAP0), (t1.clone(), CAP1)];
    assert_eq!(
        w.client().config(),
        Config {
            pool: w.pool.clone(),
            token0: t0.clone(),
            token1: t1.clone(),
            pool_code: code.clone(),
            fee_to: w.fee_to.clone(),
            fee_caps: caps.clone(),
        }
    );
    let make = |pool: &Address,
                a: &Address,
                b: &Address,
                code: &BytesN<32>,
                fee_to: &Address,
                caps: &soroban_sdk::Map<Address, i128>| {
        let pool = pool.clone();
        let args = (
            pool,
            a.clone(),
            b.clone(),
            code.clone(),
            fee_to.clone(),
            caps.clone(),
        );
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            register_swap(e, args);
        }))
        .is_ok()
    };
    let f = &w.fee_to;
    let other = asset(e);
    assert!(make(&w.pool, &t0, &t1, &code, f, &caps));
    // Fee recipient is the pool or a token.
    for bad in [&w.pool, &t0, &t1] {
        assert!(!make(&w.pool, &t0, &t1, &code, bad, &caps));
    }
    // Same token twice, the pool as a token, a token that is not an asset contract.
    assert!(!make(&w.pool, &t0, &t0, &code, f, &caps));
    assert!(!make(&t0, &t0, &t1, &code, f, &caps));
    assert!(!make(&w.pool, &t0, &w.pool, &code, f, &caps));
    assert!(!make(&w.pool, &t0, &w.swap, &code, f, &caps));
    // Caps: missing, extra, of another token, zero, negative.
    for bad in [
        map![e, (t0.clone(), CAP0)],
        map![e, (t0.clone(), 1), (t1.clone(), 1), (other.clone(), 1)],
        map![e, (t0.clone(), 1), (other.clone(), 1)],
        map![e, (t0.clone(), 0), (t1.clone(), 1)],
        map![e, (t0.clone(), 1), (t1.clone(), -1)],
    ] {
        assert!(!make(&w.pool, &t0, &t1, &code, f, &bad));
    }
    // Another code hash, or a pool that is not a contract.
    assert!(!make(&w.pool, &t0, &t1, &empty_wasm(e, 1), f, &caps));
    assert!(!make(&Address::generate(e), &t0, &t1, &code, f, &caps));
}

#[test]
fn the_fee_recipient_cannot_be_the_contract_itself() {
    let w = W::new();
    let e = &w.env;
    let [t0, t1] = w.tokens.clone();
    let me = Address::generate(e);
    let args = (
        w.pool.clone(),
        t0.clone(),
        t1.clone(),
        code_of(&w.pool),
        me.clone(),
        map![e, (t0, CAP0), (t1, CAP1)],
    );
    let made = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.register_at(&me, AssetSwap, args)
    }));
    assert!(made.is_err());
}

#[test]
fn a_pool_whose_code_changed_is_not_called() {
    let w = W::new();
    w.set(|_| {});
    let mut a = w.args(0, 0);
    let other = empty_wasm(&w.env, 1);
    w.env.as_contract(&w.pool, || {
        w.env
            .deployer()
            .update_current_contract(ContractExecutable::Wasm(other.clone()));
    });
    assert_eq!(code_of(&w.pool), other);
    a.fee = FEE;
    w.refuse(&a, Some(Error::CodeMismatch));
}

#[test]
fn an_executable_reference_is_resolved_and_a_retargeted_one_refused() {
    let env = Env::default();
    let first = empty_wasm(&env, 1);
    let second = empty_wasm(&env, 2);
    let owner = env.register(CodeOwner, ());
    env.mock_all_auths();
    CodeOwnerClient::new(&env, &owner).point(&first);
    let pool = CodeOwnerClient::new(&env, &owner).deploy();
    env.set_auths(&[]);
    assert_eq!(code_of(&pool), first);
    let w = W::with_pool(env, pool);
    // The pinned code has no `swap`: the call is made and fails.
    w.refuse(&w.args(0, 0), Some(Error::PoolCallFailed));
    w.env.mock_all_auths();
    CodeOwnerClient::new(&w.env, &owner).point(&second);
    w.env.set_auths(&[]);
    w.refuse(&w.args(0, 0), Some(Error::CodeMismatch));
}

// ------------------------------------------------------------------ cost

/// Needs `SWAP_WASM`. The pool is a stand-in, so the pool's own cost is not in these figures.
#[test]
#[ignore = "needs SWAP_WASM"]
fn resources_of_one_swap() {
    assert!(std::env::var("SWAP_WASM").is_ok());
    for (from, fee_idx) in [(0, 0), (1, 1)] {
        let w = W::new();
        w.set(|_| {});
        let mut a = w.args(from, fee_idx);
        a.recipient = Address::generate(&w.env);
        assert_eq!(w.go(&a), Ok(OUT));
        println!("{:#?}", w.env.cost_estimate().resources());
        println!("{:#?}", w.env.cost_estimate().fee());
    }
}
