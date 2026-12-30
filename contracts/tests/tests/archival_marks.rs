//! A mark that something was used (a deposit key, an intent, a ticket nonce, an operation id, a router
//! receipt) must never read as unused because its lifetime ran out.
//!
//! Evidence class LOCAL_UNIT, with testnet's state archival settings, native contracts, fixture pools and
//! mocked authorization. Two halves of what the network can do with a lapsed persistent entry:
//!
//! 1. The transaction lists it for restoration: the old value comes back and the repeat is refused. The
//!    test host restores by itself on access, which is that path.
//! 2. It does not: `the_network_never_runs_a_call_over_a_lapsed_entry_it_did_not_restore` runs the host
//!    function the way a validator does (enforcing footprint) and shows the call fails before any contract
//!    code, and that a key left out of the footprint cannot be read at all.
//!
//! There is no third way: a persistent entry is never deleted by lapsing.

#![allow(dead_code)]

mod asset_world;

use asset_common::{mode, USDC};
use asset_world::{outcome, Setup, Terms, World};
use soroban_env_host::budget::Budget;
use soroban_env_host::e2e_invoke::{invoke_host_function, TtlLedgerEntryMeta};
use soroban_env_host::LedgerInfo;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::xdr::{
    AccountId, ContractDataDurability, HostFunction, InvokeContractArgs, LedgerEntry,
    LedgerEntryData, LedgerFootprint, LedgerKey, Limits, PublicKey, ScAddress, ScSymbol, ScVal,
    SorobanResources, Uint256, WriteXdr,
};
use soroban_sdk::{xdr::ToXdr as _, Address, Bytes, BytesN, Env, Map, TryFromVal};
use sync_common::{action, Intent, TTL_EXTEND_TO};
use sync_payment_router::{Error as RouterError, Fee, PaymentRouter, PaymentRouterClient};
use sync_tests::UNIT;

const MIN_PERSISTENT: u32 = 120_960;
const MIN_TEMP: u32 = 720;
const MAX_TTL: u32 = 3_110_400;
const FAR: u64 = 1 << 40;

fn testnet_lifetimes(env: &Env) {
    env.ledger().with_mut(|l| {
        l.min_persistent_entry_ttl = MIN_PERSISTENT;
        l.min_temp_entry_ttl = MIN_TEMP;
        l.max_entry_ttl = MAX_TTL;
    });
}

/// Past every lifetime any Sync contract asks for.
fn lapse(env: &Env) {
    env.ledger().with_mut(|l| {
        l.sequence_number += TTL_EXTEND_TO + MIN_PERSISTENT;
        l.timestamp += u64::from(TTL_EXTEND_TO + MIN_PERSISTENT) * 5;
    });
}

/// The persistent entries of `contract` whose key starts with `variant`: (value, live_until). Reading the
/// snapshot restores nothing. A temporary entry under that name would fail the test.
fn marks(env: &Env, contract: &Address, variant: &str) -> Vec<(ScVal, u32)> {
    let want = ScAddress::from(contract);
    env.to_ledger_snapshot()
        .ledger_entries
        .iter()
        .filter_map(|(_, (entry, live))| {
            let LedgerEntryData::ContractData(d) = &entry.data else {
                return None;
            };
            let ScVal::Vec(Some(v)) = &d.key else {
                return None;
            };
            let Some(ScVal::Symbol(s)) = v.first() else {
                return None;
            };
            (d.contract == want && s.to_utf8_string_lossy() == variant).then(|| {
                assert_eq!(
                    d.durability,
                    ContractDataDurability::Persistent,
                    "{variant} must be persistent: a temporary entry is deleted when it lapses"
                );
                (d.val.clone(), live.unwrap())
            })
        })
        .collect()
}

/// The marks exist, have lapsed, and still hold their values.
fn assert_lapsed_but_kept(env: &Env, contract: &Address, variant: &str, before: &[(ScVal, u32)]) {
    let after = marks(env, contract, variant);
    assert!(!after.is_empty(), "{variant}: no mark was written");
    assert_eq!(
        after.iter().map(|x| &x.0).collect::<Vec<_>>(),
        before.iter().map(|x| &x.0).collect::<Vec<_>>(),
        "{variant}: a mark changed or vanished"
    );
    assert!(
        after.iter().all(|x| x.1 < env.ledger().sequence()),
        "{variant}: the test did not get past the mark's lifetime"
    );
}

#[test]
fn usdc_vault_deposit_keys_intents_and_ticket_nonces_stay_used() {
    use sync_common::PoolRule;
    use sync_tests::{Opts, H};

    let h = H::with(Opts {
        members: 2,
        activate: false,
        ..Opts::default()
    });
    let e = h.env.clone();
    testnet_lifetimes(&e);
    e.cost_estimate().budget().reset_unlimited();
    let mut params = h.params(1);
    let mut rules = soroban_sdk::Vec::new(&e);
    rules.push_back(PoolRule {
        wasm_hash: h.wasm_hash(&h.pool),
        pool: h.pool.clone(),
        max_exposure_bps: 9_000,
    });
    params.pools = rules;
    params.period_secs = FAR;
    params.agent_expires_at = FAR;
    params.expires_at = FAR;
    params.approval_deadline = FAR;
    let hash = h.activate(&params);
    let root = h.open_root();
    e.mock_all_auths();

    let member = h.members[0].clone();
    StellarAssetClient::new(&e, &h.asset).mint(&member, &(500 * UNIT));
    let key = BytesN::from_array(&e, &[0x22; 32]);
    let deposit = || {
        h.v()
            .try_deposit(&member, &(100 * UNIT), &0, &key, &hash, &FAR, &h.quote())
    };
    deposit().unwrap().unwrap();

    let intent = Intent {
        id: BytesN::from_array(&e, &[0xA1; 32]),
        member: member.clone(),
        receiver: Address::generate(&e),
        max_amount: 5 * UNIT,
        min_shares: sync_tests::MIN_MINT,
        mandate_hash: hash.clone(),
        expires_at: FAR,
    };
    h.v().register_intent(&intent);
    h.v().cancel_intent(&member, &intent.id);

    let mut ticket = h.ticket(root, action::SUPPLY, 10 * UNIT);
    ticket.deadline = FAR;
    ticket.nonce = BytesN::from_array(&e, &[7; 32]);
    h.v().execute(&ticket);

    let used = [
        (&h.vault, "UsedDeposit"),
        (&h.vault, "IntentUsed"),
        (&h.authority, "Nonce"),
    ]
    .map(|(c, name)| (c.clone(), name, marks(&e, c, name)));
    let shares = h.v().shares(&member);
    let cash = h.balance(&member);

    lapse(&e);
    for (contract, name, before) in &used {
        assert_lapsed_but_kept(&e, contract, name, before);
    }

    // The exact refusal, so each repeat is stopped by its mark and by nothing else.
    assert_eq!(
        format!("{:?}", deposit()),
        "Err(Ok(Error(Contract, #307)))",
        "the deposit key was taken again"
    );
    assert_eq!(
        format!("{:?}", h.v().try_register_intent(&intent)),
        "Err(Ok(Error(Contract, #317)))"
    );
    assert_eq!(
        format!("{:?}", h.v().try_cancel_intent(&member, &intent.id)),
        "Err(Ok(Error(Contract, #320)))"
    );
    assert_eq!(
        format!("{:?}", h.v().try_execute(&ticket)),
        "Err(Ok(Error(Contract, #218)))"
    );
    assert_eq!(h.v().shares(&member), shares);
    assert_eq!(h.balance(&member), cash);
}

#[test]
fn router_receipts_stay_used() {
    let env = Env::default();
    testnet_lifetimes(&env);
    env.mock_all_auths();
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let fee_to = Address::generate(&env);
    let mut caps = Map::new(&env);
    caps.set(token.clone(), 10 * UNIT);
    let code = BytesN::from_array(&env, &[1; 32]);
    let router = env.register(
        PaymentRouter,
        (
            fee_to,
            caps,
            code.clone(),
            code.clone(),
            code,
            Address::generate(&env),
        ),
    );
    let client = PaymentRouterClient::new(&env, &router);
    let (member, to) = (Address::generate(&env), Address::generate(&env));
    StellarAssetClient::new(&env, &token).mint(&member, &(100 * UNIT));
    // The member chooses the fee's last ledger; the longest one is the case the receipt must cover.
    let fee = Fee {
        token: token.clone(),
        amount: UNIT,
        expires_ledger: u32::MAX,
        id: BytesN::from_array(&env, &[3; 32]),
    };
    client.pay(&member, &token, &to, &(10 * UNIT), &fee);
    let before = marks(&env, &router, "Receipt");
    let receipt = client.receipt(&member, &fee.id).unwrap();
    let held = soroban_sdk::token::Client::new(&env, &token).balance(&member);

    lapse(&env);
    assert_lapsed_but_kept(&env, &router, "Receipt", &before);
    assert_eq!(
        client.try_pay(&member, &token, &to, &(10 * UNIT), &fee),
        Err(Ok(RouterError::Used.into())),
        "the receipt read as absent"
    );
    assert_eq!(client.receipt(&member, &fee.id), Some(receipt));
    assert_eq!(
        soroban_sdk::token::Client::new(&env, &token).balance(&member),
        held
    );
}

#[test]
fn asset_vault_operations_intents_and_ticket_nonces_stay_used() {
    let setup = Setup::new(mode::USDC_ONLY);
    let mut terms = Terms::new(mode::USDC_ONLY);
    terms.expires_at = FAR;
    terms.agent_expires_at = FAR;
    terms.period_secs = FAR;
    let w = World::new(&setup);
    let env = &w.env;
    testnet_lifetimes(env);
    w.adopt("mandate-1", &terms);
    for who in &terms.members {
        w.mint(USDC, &w.addr(who), 1_000 * UNIT);
    }

    let member = w.addr(&terms.members[0]);
    let op = BytesN::from_array(env, &[0x51; 32]);
    let deposit = || {
        outcome(w.v().try_deposit(
            &member,
            &member,
            &USDC,
            &(100 * UNIT),
            &0,
            &w.hash("mandate-1"),
            &FAR,
            &op,
            &true,
        ))
    };
    deposit().unwrap();

    let receiver = Address::generate(env);
    let nonce = BytesN::from_array(env, &[0x52; 32]);
    let mut bytes: Bytes = member.clone().to_xdr(env);
    bytes.append(&receiver.clone().to_xdr(env));
    bytes.append(&Bytes::from_array(env, &nonce.to_array()));
    let intent = Intent {
        id: env.crypto().sha256(&bytes).into(),
        member: member.clone(),
        receiver,
        max_amount: 5 * UNIT,
        min_shares: sync_tests::MIN_MINT,
        mandate_hash: w.hash("mandate-1"),
        expires_at: FAR,
    };
    w.v().register_intent(&intent, &nonce, &UNIT);
    w.v().cancel_intent(&member, &intent.id);

    let mut ticket = w.ticket(action::SUPPLY, &w.pools["p"], USDC, 10 * UNIT);
    ticket.deadline = FAR;
    w.exec(&ticket).unwrap();

    let used = [
        (&w.vault, "UsedOp"),
        (&w.vault, "IntentUsed"),
        (&w.authority, "Nonce"),
    ]
    .map(|(c, name)| (c.clone(), name, marks(env, c, name)));
    let cash = w.balance(USDC, &member);

    lapse(env);
    for (contract, name, before) in &used {
        assert_lapsed_but_kept(env, contract, name, before);
    }

    assert_eq!(deposit(), Err("OpUsed"), "the operation id was taken again");
    assert_eq!(
        outcome(w.v().try_register_intent(&intent, &nonce, &UNIT)),
        Err("IntentExists")
    );
    assert_eq!(
        outcome(w.v().try_cancel_intent(&member, &intent.id)),
        Err("IntentUsed")
    );
    assert_eq!(w.exec(&ticket), Err("NonceUsed"));
    assert_eq!(w.balance(USDC, &member), cash);
}

// ---- the network's side ----

fn xdr<T: WriteXdr>(x: &T) -> Vec<u8> {
    x.to_xdr(Limits::none()).unwrap()
}

/// `name(args)` on `contract` run as a validator runs it: an enforcing footprint of the read-write `keys`,
/// the indices in `restored` listed for restoration.
fn network_call(
    env: &Env,
    contract: &Address,
    name: &str,
    args: Vec<ScVal>,
    keys: &[LedgerKey],
    restored: &[u32],
) -> Result<bool, ()> {
    let sequence = env.ledger().sequence();
    let snapshot = env.to_ledger_snapshot();
    let ledger_entries: Vec<(Option<Vec<u8>>, Option<TtlLedgerEntryMeta>)> = keys
        .iter()
        .enumerate()
        .map(|(i, key)| {
            let found: Option<(&LedgerEntry, Option<u32>)> = snapshot
                .ledger_entries
                .iter()
                .find(|(k, _)| k.as_ref() == key)
                .map(|(_, (e, live))| (e.as_ref(), *live));
            let Some((entry, live)) = found else {
                return (None, None);
            };
            let entry = xdr(entry);
            let meta = live.map(|l| TtlLedgerEntryMeta {
                // Core gives a restored entry its new lifetime before the call runs.
                live_until_ledger: if restored.contains(&(i as u32)) {
                    sequence + MIN_PERSISTENT - 1
                } else {
                    l
                },
                entry_size_for_rent: entry.len() as u32,
            });
            (Some(entry), meta)
        })
        .collect();
    let function = HostFunction::InvokeContract(InvokeContractArgs {
        contract_address: ScAddress::from(contract),
        function_name: ScSymbol(name.try_into().unwrap()),
        args: args.try_into().unwrap(),
    });
    let resources = SorobanResources {
        footprint: LedgerFootprint {
            read_only: Default::default(),
            read_write: keys.to_vec().try_into().unwrap(),
        },
        instructions: 100_000_000,
        disk_read_bytes: 200_000,
        write_bytes: 100_000,
    };
    let info = LedgerInfo {
        protocol_version: env.to_ledger_snapshot().protocol_version,
        sequence_number: sequence,
        timestamp: env.ledger().timestamp(),
        network_id: env.ledger().network_id().to_array(),
        base_reserve: 5_000_000,
        min_temp_entry_ttl: MIN_TEMP,
        min_persistent_entry_ttl: MIN_PERSISTENT,
        max_entry_ttl: MAX_TTL,
    };
    let budget = Budget::default();
    budget.reset_unlimited().unwrap();
    let source = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([9; 32])));
    let mut diagnostics = Vec::new();
    let out = invoke_host_function(
        &budget,
        false,
        xdr(&function),
        xdr(&resources),
        restored,
        xdr(&source),
        std::iter::empty::<Vec<u8>>(),
        info,
        ledger_entries.into_iter(),
        vec![0u8; 32],
        &mut diagnostics,
        None,
        None,
    )
    .map_err(|_| ())?;
    out.encoded_invoke_result.map(|_| true).map_err(|_| ())
}

#[test]
fn the_network_never_runs_a_call_over_a_lapsed_entry_it_did_not_restore() {
    let env = Env::default();
    testnet_lifetimes(&env);
    env.mock_all_auths();
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let fee_to = Address::generate(&env);
    let mut caps = Map::new(&env);
    caps.set(token.clone(), 10 * UNIT);
    let code = BytesN::from_array(&env, &[1; 32]);
    let router = env.register(
        PaymentRouter,
        (
            fee_to,
            caps,
            code.clone(),
            code.clone(),
            code,
            Address::generate(&env),
        ),
    );
    let member = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&member, &(100 * UNIT));
    let fee = Fee {
        token: token.clone(),
        amount: UNIT,
        expires_ledger: u32::MAX,
        id: BytesN::from_array(&env, &[3; 32]),
    };
    PaymentRouterClient::new(&env, &router).pay(
        &member,
        &token,
        &Address::generate(&env),
        &UNIT,
        &fee,
    );
    lapse(&env);

    // A mark (the receipt), and a token contract to call: it needs no code entry.
    let snapshot = env.to_ledger_snapshot();
    let key_of = |contract: &Address, instance: bool| -> LedgerKey {
        let want = ScAddress::from(contract);
        snapshot
            .ledger_entries
            .iter()
            .find_map(|(k, _)| match k.as_ref() {
                LedgerKey::ContractData(d)
                    if d.contract == want
                        && (d.key == ScVal::LedgerKeyContractInstance) == instance =>
                {
                    Some(k.as_ref().clone())
                }
                _ => None,
            })
            .unwrap()
    };
    let receipt = key_of(&router, false);
    let token_instance = key_of(&token, true);
    let call = |keys: &[LedgerKey], restored: &[u32]| {
        network_call(&env, &token, "decimals", Vec::new(), keys, restored)
    };

    // The token's own instance lapsed too: with it restored and nothing else named, the call runs.
    assert_eq!(call(std::slice::from_ref(&token_instance), &[0]), Ok(true));
    // Naming the lapsed receipt without restoring it: refused before any contract code.
    assert_eq!(
        call(&[token_instance.clone(), receipt.clone()], &[0]),
        Err(())
    );
    // Listed for restoration: the call runs.
    assert_eq!(
        call(&[token_instance.clone(), receipt.clone()], &[0, 1]),
        Ok(true)
    );
    // And a call that does not name a key cannot read it: the holder's balance is outside the footprint.
    let holder = ScVal::try_from_val(&env, &member.to_val()).unwrap();
    assert_eq!(
        network_call(
            &env,
            &token,
            "balance",
            vec![holder],
            &[token_instance],
            &[0]
        ),
        Err(())
    );
}
