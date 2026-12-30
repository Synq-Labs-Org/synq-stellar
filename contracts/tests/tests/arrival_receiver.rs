//! Arrival receiver: real contract and Stellar Asset Contract (plus a hostile test token) in the local
//! host. No live deployment and no wallet signature. Every test is LOCAL_UNIT unless noted.

use std::panic::AssertUnwindSafe;

use soroban_sdk::testutils::{Address as _, EnvTestConfig, Ledger as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, BytesN, Env, Map,
};
use sync_arrival_receiver::{ArrivalReceiver, ArrivalReceiverClient, Config};
use sync_tests::code;

const NOW: u64 = 1_000_000_000;

fn new_env() -> Env {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().with_mut(|l| {
        l.timestamp = NOW;
        l.sequence_number = 1_000;
        l.min_persistent_entry_ttl = 500_000;
        l.max_entry_ttl = 3_000_000;
    });
    env.cost_estimate().budget().reset_unlimited();
    env
}

fn sac_asset(env: &Env) -> Address {
    let admin = Address::generate(env);
    env.register_stellar_asset_contract_v2(admin).address()
}

fn mint(env: &Env, asset: &Address, to: &Address, amount: i128) {
    env.mock_all_auths();
    StellarAssetClient::new(env, asset).mint(to, &amount);
    env.set_auths(&[]);
}

fn salt_of(
    env: &Env,
    asset: &Address,
    recipient: &Address,
    claim_id: &BytesN<32>,
    min: i128,
    max: i128,
    recovery: &Address,
    expires_at: u64,
) -> BytesN<32> {
    env.crypto()
        .sha256(
            &(
                asset.clone(),
                recipient.clone(),
                claim_id.clone(),
                min,
                max,
                recovery.clone(),
                expires_at,
            )
                .to_xdr(env),
        )
        .into()
}

fn try_register_at(
    env: &Env,
    at: Address,
    asset: Address,
    recipient: Address,
    claim_id: BytesN<32>,
    min: i128,
    max: i128,
    recovery: Address,
    expires_at: u64,
) -> bool {
    std::panic::catch_unwind(AssertUnwindSafe(|| {
        env.register_at(
            &at,
            ArrivalReceiver,
            (asset, recipient, claim_id, min, max, recovery, expires_at),
        );
    }))
    .is_err()
}

fn try_register(
    env: &Env,
    asset: Address,
    recipient: Address,
    claim_id: BytesN<32>,
    min: i128,
    max: i128,
    recovery: Address,
    expires_at: u64,
) -> bool {
    std::panic::catch_unwind(AssertUnwindSafe(|| {
        env.register(
            ArrivalReceiver,
            (asset, recipient, claim_id, min, max, recovery, expires_at),
        );
    }))
    .is_err()
}

struct Setup {
    env: Env,
    asset: Address,
    recipient: Address,
    recovery: Address,
    receiver: Address,
    expires_at: u64,
}

impl Setup {
    fn new(min: i128, max: i128, expires_at: u64) -> Setup {
        let env = new_env();
        let asset = sac_asset(&env);
        let recipient = Address::generate(&env);
        let recovery = Address::generate(&env);
        let receiver = env.register(
            ArrivalReceiver,
            (
                asset.clone(),
                recipient.clone(),
                BytesN::from_array(&env, &[7; 32]),
                min,
                max,
                recovery.clone(),
                expires_at,
            ),
        );
        Setup {
            env,
            asset,
            recipient,
            recovery,
            receiver,
            expires_at,
        }
    }
    fn c(&self) -> ArrivalReceiverClient<'_> {
        ArrivalReceiverClient::new(&self.env, &self.receiver)
    }
    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.asset)
    }
    fn fund(&self, amount: i128) {
        mint(&self.env, &self.asset, &self.receiver, amount);
    }
    fn balance(&self, who: &Address) -> i128 {
        self.token().balance(who)
    }
    fn at(&self, timestamp: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = timestamp);
    }
}

#[test]
fn constructor_refuses_every_bad_field_and_self_or_token_addresses() {
    let env = new_env();
    let asset = sac_asset(&env);
    let recipient = Address::generate(&env);
    let recovery = Address::generate(&env);
    let claim = BytesN::from_array(&env, &[1; 32]);
    let future = NOW + 1_000;
    // Positive min <= max and expiry strictly in the future.
    assert!(try_register(&env, asset.clone(), recipient.clone(), claim.clone(), 0, 10, recovery.clone(), future));
    assert!(try_register(&env, asset.clone(), recipient.clone(), claim.clone(), -1, 10, recovery.clone(), future));
    assert!(try_register(&env, asset.clone(), recipient.clone(), claim.clone(), 10, 0, recovery.clone(), future));
    assert!(try_register(&env, asset.clone(), recipient.clone(), claim.clone(), 20, 10, recovery.clone(), future));
    assert!(try_register(&env, asset.clone(), recipient.clone(), claim.clone(), 10, 20, recovery.clone(), NOW));
    assert!(try_register(&env, asset.clone(), recipient.clone(), claim.clone(), 10, 20, recovery.clone(), NOW - 1));
    // The receiver itself and the token are never a recipient or a recovery address.
    let me = Address::generate(&env);
    assert!(try_register_at(&env, me.clone(), asset.clone(), me.clone(), claim.clone(), 10, 20, recovery.clone(), future));
    assert!(try_register_at(&env, me.clone(), asset.clone(), recipient.clone(), claim.clone(), 10, 20, me.clone(), future));
    assert!(try_register_at(&env, me.clone(), asset.clone(), asset.clone(), claim.clone(), 10, 20, recovery.clone(), future));
    assert!(try_register_at(&env, me.clone(), asset.clone(), recipient.clone(), claim.clone(), 10, 20, asset.clone(), future));
    // A valid one still works with exact equality min == max and future expiry.
    assert!(!try_register(&env, asset, recipient, claim, 10, 10, recovery, future));
}

#[test]
fn finalize_once_below_min_and_excess_to_recovery() {
    let s = Setup::new(100, 300, NOW + 1_000);
    s.fund(99);
    assert_eq!(code(s.c().try_finalize()), 808);
    assert!(!s.c().is_finalized());
    assert_eq!(s.balance(&s.receiver), 99);
    s.fund(1);
    assert_eq!(s.c().finalize(), 100);
    assert!(s.c().is_finalized());
    assert_eq!(s.balance(&s.recipient), 100);
    assert_eq!(s.balance(&s.receiver), 0);
    assert_eq!(code(s.c().try_finalize()), 806);
    s.fund(50);
    assert_eq!(s.c().recover(), 50);
    assert_eq!(s.balance(&s.recovery), 50);
    assert_eq!(code(s.c().try_recover()), 810);
    s.fund(25);
    assert_eq!(s.c().recover(), 25);
    assert_eq!(s.balance(&s.recovery), 75);
    assert_eq!(s.balance(&s.recipient), 100);

    // Above maximum: finalize pays at most max; excess is recoverable only to recovery.
    let big = Setup::new(100, 300, NOW + 1_000);
    big.fund(450);
    assert_eq!(big.c().finalize(), 300);
    assert_eq!(big.balance(&big.recipient), 300);
    assert_eq!(big.balance(&big.receiver), 150);
    assert_eq!(big.c().recover(), 150);
    assert_eq!(big.balance(&big.recovery), 150);
    assert_eq!(big.balance(&big.recipient), 300);
}

#[test]
fn expiry_boundary_and_late_funds_go_only_to_recovery() {
    let exp = NOW + 100;
    let a = Setup::new(10, 20, exp);
    a.fund(15);
    a.at(exp - 1);
    assert_eq!(a.c().finalize(), 15);
    assert_eq!(a.balance(&a.recipient), 15);

    let b = Setup::new(10, 20, exp);
    b.fund(15);
    b.at(exp - 1);
    assert_eq!(code(b.c().try_recover()), 809);
    b.at(exp);
    assert_eq!(code(b.c().try_finalize()), 807);
    assert_eq!(b.c().recover(), 15);
    assert_eq!(b.balance(&b.recovery), 15);
    // A late arrival after expiry and after recovery follows the same fixed recovery path.
    b.fund(7);
    assert_eq!(b.c().recover(), 7);
    assert_eq!(b.balance(&b.recovery), 22);
    assert_eq!(b.balance(&b.recipient), 0);
}

#[test]
fn only_the_fixed_recipient_and_recovery_are_paid_and_caller_gets_nothing() {
    let s = Setup::new(10, 20, NOW + 100);
    s.fund(15);
    let outsider = Address::generate(&s.env);
    // No authorization entries: anyone can submit, and no caller address is an argument.
    s.env.set_auths(&[]);
    assert_eq!(s.c().finalize(), 15);
    assert_eq!(s.balance(&s.recipient), 15);
    assert_eq!(s.balance(&outsider), 0);
    s.fund(30);
    assert_eq!(s.c().recover(), 30);
    assert_eq!(s.balance(&s.recovery), 30);
    assert_eq!(s.balance(&outsider), 0);
    assert_eq!(s.c().config(), Config {
        asset: s.asset.clone(),
        recipient: s.recipient.clone(),
        claim_id: BytesN::from_array(&s.env, &[7; 32]),
        min_amount: 10,
        max_amount: 20,
        recovery: s.recovery.clone(),
        expires_at: s.expires_at,
    });
}

// ---- a hostile test token: can block a destination and can re-enter the receiver ----

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum TokenError {
    Blocked = 1,
    Insufficient = 2,
}

#[contracttype]
#[derive(Clone)]
enum TokenKey {
    Balances,
    Blocked,
    ReentryReceiver,
    ReentryMode,
    ReentryRefused,
}

#[contract]
pub struct TestToken;

#[contractimpl]
impl TestToken {
    pub fn mint(env: Env, to: Address, amount: i128) {
        let mut m: Map<Address, i128> = env
            .storage()
            .instance()
            .get(&TokenKey::Balances)
            .unwrap_or_else(|| Map::new(&env));
        let old = m.get(to.clone()).unwrap_or(0);
        m.set(to, old + amount);
        env.storage().instance().set(&TokenKey::Balances, &m);
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        let m: Map<Address, i128> = env
            .storage()
            .instance()
            .get(&TokenKey::Balances)
            .unwrap_or_else(|| Map::new(&env));
        m.get(id).unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        if let Some(blocked) = env
            .storage()
            .instance()
            .get::<_, Address>(&TokenKey::Blocked)
        {
            if blocked == to {
                panic_with_error!(&env, TokenError::Blocked);
            }
        }
        let mode: u32 = env
            .storage()
            .instance()
            .get(&TokenKey::ReentryMode)
            .unwrap_or(0);
        if mode != 0 {
            env.storage().instance().set(&TokenKey::ReentryMode, &0u32);
            let receiver: Address = env
                .storage()
                .instance()
                .get(&TokenKey::ReentryReceiver)
                .unwrap();
            let client = ArrivalReceiverClient::new(&env, &receiver);
            let refused = if mode == 1 {
                client.try_finalize().is_err()
            } else {
                client.try_recover().is_err()
            };
            env.storage()
                .instance()
                .set(&TokenKey::ReentryRefused, &refused);
        }
        let mut m: Map<Address, i128> = env
            .storage()
            .instance()
            .get(&TokenKey::Balances)
            .unwrap_or_else(|| Map::new(&env));
        let have = m.get(from.clone()).unwrap_or(0);
        if have < amount {
            panic_with_error!(&env, TokenError::Insufficient);
        }
        m.set(from, have - amount);
        let got = m.get(to.clone()).unwrap_or(0);
        m.set(to, got + amount);
        env.storage().instance().set(&TokenKey::Balances, &m);
    }

    pub fn block(env: Env, who: Address) {
        env.storage().instance().set(&TokenKey::Blocked, &who);
    }

    pub fn unblock(env: Env) {
        env.storage().instance().remove(&TokenKey::Blocked);
    }

    pub fn reenter(env: Env, receiver: Address, mode: u32) {
        env.storage().instance().set(&TokenKey::ReentryReceiver, &receiver);
        env.storage().instance().set(&TokenKey::ReentryMode, &mode);
    }

    pub fn reentry_refused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&TokenKey::ReentryRefused)
            .unwrap_or(false)
    }
}

#[test]
fn recipient_cannot_receive_does_not_block_recovery_after_expiry() {
    let env = new_env();
    let token = env.register(TestToken, ());
    let recipient = Address::generate(&env);
    let recovery = Address::generate(&env);
    let receiver = env.register(
        ArrivalReceiver,
        (
            token.clone(),
            recipient.clone(),
            BytesN::from_array(&env, &[2; 32]),
            100i128,
            300i128,
            recovery.clone(),
            NOW + 100,
        ),
    );
    let client = ArrivalReceiverClient::new(&env, &receiver);
    let t = TestTokenClient::new(&env, &token);
    t.mint(&receiver, &200);
    // Missing trustline is a token transfer failure: the whole finalize reverts, including its flag.
    t.block(&recipient);
    assert!(client.try_finalize().is_err());
    assert!(!client.is_finalized());
    assert_eq!(t.balance(&receiver), 200);
    assert_eq!(t.balance(&recipient), 0);
    // Before expiry recovery is still closed.
    env.ledger().with_mut(|l| l.timestamp = NOW + 99);
    assert_eq!(code(client.try_recover()), 809);
    // At expiry recovery is open and pays only the fixed recovery address; the blocked recipient is irrelevant.
    env.ledger().with_mut(|l| l.timestamp = NOW + 100);
    assert_eq!(client.recover(), 200);
    assert_eq!(t.balance(&recovery), 200);
    assert_eq!(t.balance(&receiver), 0);
    // The recipient can still be fixed later in another receiver; here nothing was lost.
}

#[test]
fn recovery_cannot_receive_is_retriable_and_does_not_block_finalize() {
    let env = new_env();
    let token = env.register(TestToken, ());
    let recipient = Address::generate(&env);
    let recovery = Address::generate(&env);
    let receiver = env.register(
        ArrivalReceiver,
        (
            token.clone(),
            recipient.clone(),
            BytesN::from_array(&env, &[3; 32]),
            100i128,
            300i128,
            recovery.clone(),
            NOW + 100,
        ),
    );
    let client = ArrivalReceiverClient::new(&env, &receiver);
    let t = TestTokenClient::new(&env, &token);
    t.mint(&receiver, &450);
    // Recovery address blocked does not prevent finalize to the recipient.
    t.block(&recovery);
    assert_eq!(client.finalize(), 300);
    assert_eq!(t.balance(&recipient), 300);
    assert_eq!(t.balance(&receiver), 150);
    assert!(client.try_recover().is_err());
    assert_eq!(t.balance(&receiver), 150);
    // Once recovery can receive, retry succeeds; nothing was stranded or resent.
    t.unblock();
    assert_eq!(client.recover(), 150);
    assert_eq!(t.balance(&recovery), 150);
    assert_eq!(t.balance(&recipient), 300);
    assert_eq!(t.balance(&receiver), 0);
}

#[test]
fn reentrant_token_cannot_finalize_or_recover_twice() {
    for mode in [1u32, 2u32] {
        let env = new_env();
        let token = env.register(TestToken, ());
        let recipient = Address::generate(&env);
        let recovery = Address::generate(&env);
        let receiver = env.register(
            ArrivalReceiver,
            (
                token.clone(),
                recipient.clone(),
                BytesN::from_array(&env, &[4; 32]),
                100i128,
                300i128,
                recovery.clone(),
                NOW + 1_000,
            ),
        );
        let client = ArrivalReceiverClient::new(&env, &receiver);
        let t = TestTokenClient::new(&env, &token);
        t.mint(&receiver, &200);
        t.reenter(&receiver, &mode);
        assert_eq!(client.finalize(), 200);
        assert!(client.is_finalized());
        assert!(t.reentry_refused(), "mode {mode} re-entry was not refused");
        assert_eq!(t.balance(&recipient), 200);
        assert_eq!(t.balance(&receiver), 0);
        assert_eq!(t.balance(&recovery), 0);
        assert_eq!(code(client.try_finalize()), 806);
        // A hostile token can still transfer only to the fixed recipient; no caller got funds.
        assert_eq!(code(client.try_recover()), 810);
    }
}

#[test]
fn deterministic_address_is_fixed_by_config_and_deployer_and_cannot_be_replaced() {
    let env = new_env();
    let deployer = Address::generate(&env);
    let other_deployer = Address::generate(&env);
    let asset = sac_asset(&env);
    let recipient = Address::generate(&env);
    let recovery = Address::generate(&env);
    let claim = BytesN::from_array(&env, &[5; 32]);
    let min = 100i128;
    let max = 300i128;
    let expires = NOW + 10_000;
    let salt = salt_of(&env, &asset, &recipient, &claim, min, max, &recovery, expires);
    let predicted = env
        .deployer()
        .with_address(deployer.clone(), salt.clone())
        .deployed_address();
    // The address is computable before deployment and is not yet deployed.
    assert_eq!(predicted.executable(), None);
    assert_ne!(
        predicted,
        env.deployer()
            .with_address(other_deployer.clone(), salt.clone())
            .deployed_address(),
        "another deployer must not be able to land at the shown address"
    );
    env.register_at(
        &predicted,
        ArrivalReceiver,
        (
            asset.clone(),
            recipient.clone(),
            claim.clone(),
            min,
            max,
            recovery.clone(),
            expires,
        ),
    );
    let client = ArrivalReceiverClient::new(&env, &predicted);
    assert_eq!(client.salt(), salt);
    assert_eq!(client.config(), Config {
        asset: asset.clone(),
        recipient: recipient.clone(),
        claim_id: claim.clone(),
        min_amount: min,
        max_amount: max,
        recovery: recovery.clone(),
        expires_at: expires,
    });
    // The deployed native contract has a Wasm executable; another deployment at the shown address fails.
    let wasm_hash = match predicted.executable() {
        Some(soroban_sdk::Executable::Wasm(h)) => h,
        other => panic!("expected Wasm executable, got {other:?}"),
    };
    let replaced = std::panic::catch_unwind(AssertUnwindSafe(|| {
        env.deployer()
            .with_address(deployer.clone(), salt.clone())
            .deploy_contract(
                soroban_sdk::ContractExecutable::Wasm(wasm_hash),
                (
                    asset.clone(),
                    recipient.clone(),
                    claim.clone(),
                    min,
                    max + 1,
                    recovery.clone(),
                    expires,
                ),
            );
    }));
    assert!(replaced.is_err(), "a different receiver was deployed at the shown address");
    // A different configuration gives a different salt and a different address.
    let other_salt = salt_of(&env, &asset, &recipient, &claim, min, max + 1, &recovery, expires);
    assert_ne!(other_salt, salt);
    assert_ne!(
        env.deployer()
            .with_address(deployer.clone(), other_salt)
            .deployed_address(),
        predicted
    );
    // The existing configuration still answers unchanged.
    assert_eq!(client.config().max_amount, max);
}

#[test]
fn storage_lapse_restores_config_and_finalized_flag_without_double_finalize() {
    let env = new_env();
    let asset = sac_asset(&env);
    let recipient = Address::generate(&env);
    let recovery = Address::generate(&env);
    let receiver = env.register(
        ArrivalReceiver,
        (
            asset.clone(),
            recipient.clone(),
            BytesN::from_array(&env, &[6; 32]),
            100i128,
            300i128,
            recovery.clone(),
            NOW + 1_000_000_000,
        ),
    );
    let client = ArrivalReceiverClient::new(&env, &receiver);
    let token = TokenClient::new(&env, &asset);
    mint(&env, &asset, &receiver, 450);
    assert_eq!(client.finalize(), 300);
    assert_eq!(token.balance(&recipient), 300);
    assert_eq!(token.balance(&receiver), 150);
    // Past the TTL the contract extends to (instance config, Finalized and code entries lapse).
    let jump = sync_common::TTL_EXTEND_TO + 1;
    env.ledger().with_mut(|l| l.sequence_number += jump);
    // The old Finalized flag is restored, not read as absent; a second finalize is refused.
    assert!(client.is_finalized());
    assert_eq!(code(client.try_finalize()), 806);
    // Excess still reaches only recovery after restore.
    assert_eq!(client.recover(), 150);
    assert_eq!(token.balance(&recovery), 150);

    // An unfinalized receiver also restores its config and can still finalize before expiry.
    let env2 = new_env();
    let asset2 = sac_asset(&env2);
    let recipient2 = Address::generate(&env2);
    let recovery2 = Address::generate(&env2);
    let receiver2 = env2.register(
        ArrivalReceiver,
        (
            asset2.clone(),
            recipient2.clone(),
            BytesN::from_array(&env2, &[8; 32]),
            100i128,
            300i128,
            recovery2,
            NOW + 1_000_000_000,
        ),
    );
    let client2 = ArrivalReceiverClient::new(&env2, &receiver2);
    mint(&env2, &asset2, &receiver2, 200);
    env2.ledger().with_mut(|l| l.sequence_number += jump);
    assert_eq!(client2.config().max_amount, 300);
    assert_eq!(client2.finalize(), 200);
    assert_eq!(TokenClient::new(&env2, &asset2).balance(&recipient2), 200);
}

/// The server derives the receiver's address from this salt before anything is deployed
/// (workers/arrivals/test/salt.test.ts asserts the same vector).
#[test]
fn the_salt_is_the_vector_the_server_computes() {
    let env = new_env();
    let address = |s: &str| Address::from_str(&env, s);
    let salt = salt_of(
        &env,
        &address("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"),
        &address("GB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4BHM"),
        &BytesN::from_array(&env, &[0xab; 32]),
        9_000_000,
        10_000_000,
        &address("CCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYIAM"),
        1_900_000_000,
    );
    assert_eq!(salt.to_array(), [0x9f, 0x52, 0xcf, 0x9a, 0xd7, 0x47, 0x33, 0x26, 0x2e, 0x72, 0x6e, 0x82, 0x37, 0x4d, 0x42, 0xd7, 0x77, 0x65, 0xa2, 0xc8, 0x4a, 0x92, 0x3a, 0x5e, 0x21, 0x68, 0x9d, 0xb2, 0xa5, 0x9d, 0x15, 0x65]);
}
