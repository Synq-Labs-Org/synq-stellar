//! The release payment router and account factory against the deployed smart account and passkey verifier
//! WASM (fetched from testnet) and the release vault, mandate and authority WASM. LOCAL_UPSTREAM. Passkeys are
//! software P-256 keys (EMULATOR). Every call under test carries real signed authorization entries; mocks are
//! used only to set the world up.
//!
//! Run after `stellar contract build` and `tests/wasm/fetch-wasm.sh`:
//! `cargo test -p sync-tests --features upstream --test upstream_router`

use std::cell::Cell;
use std::collections::BTreeMap;

use base64::Engine;
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use sha2::{Digest, Sha256};
use soroban_env_host::{
    budget::Budget,
    e2e_invoke::{invoke_host_function, TtlLedgerEntryMeta},
};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    xdr::{self, Limits, ReadXdr, ScVal, WriteXdr},
    Address, Bytes, BytesN, Env, Event as _, IntoVal, Map, Symbol, TryFromVal, Val, Vec,
};
use sync_account_factory::{AccountFactoryClient, Error as FactoryError, Signer};
use sync_common::{Debt, MandateParams, NavQuote};
use sync_payment_router::{Deposit, Error, Fee, PaymentRouterClient, Receipt, Settled};

const UNIT: i128 = 10_000_000;
const NOW: u64 = 1_000_000;
const SEQ: u32 = 1_000;
/// Testnet `state_archival`.
const MIN_PERSISTENT: u32 = 120_960;
const MAX_TTL: u32 = 3_110_400;
/// The ceilings the testnet deployment uses: 1 USDC and 5 XLM.
const USDC_CAP: i128 = UNIT;
const XLM_CAP: i128 = 5 * UNIT;

fn sha(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}

fn wasm(name: &str) -> std::vec::Vec<u8> {
    let upstream = matches!(name, "account" | "verifier");
    let dir = if upstream {
        concat!(env!("CARGO_MANIFEST_DIR"), "/wasm").to_string()
    } else {
        std::env::var("SYNC_WASM_DIR").unwrap_or_else(|_| {
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../target/wasm32v1-none/release"
            )
            .to_string()
        })
    };
    std::fs::read(format!("{dir}/{name}.wasm")).unwrap_or_else(|e| panic!("{dir}/{name}: {e}"))
}

fn hash(env: &Env, name: &str) -> BytesN<32> {
    BytesN::from_array(env, &sha(&wasm(name)))
}

fn scv(env: &Env, v: impl IntoVal<Env, Val>) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
}
fn sym(s: &str) -> ScVal {
    ScVal::Symbol(s.try_into().unwrap())
}
fn bytes(b: &[u8]) -> ScVal {
    ScVal::Bytes(b.to_vec().try_into().unwrap())
}
fn map(entries: std::vec::Vec<(ScVal, ScVal)>) -> ScVal {
    ScVal::Map(Some(xdr::ScMap(
        entries
            .into_iter()
            .map(|(key, val)| xdr::ScMapEntry { key, val })
            .collect::<std::vec::Vec<_>>()
            .try_into()
            .unwrap(),
    )))
}
fn vecv(items: std::vec::Vec<ScVal>) -> ScVal {
    ScVal::Vec(Some(xdr::ScVec(items.try_into().unwrap())))
}

#[derive(Clone)]
struct Passkey {
    key: SigningKey,
    id: std::vec::Vec<u8>,
}

impl Passkey {
    fn new(n: u8) -> Passkey {
        Passkey {
            key: SigningKey::from_slice(&[n; 32]).unwrap(),
            id: std::vec![n; 20],
        }
    }
    fn key_data(&self) -> std::vec::Vec<u8> {
        let mut out = self
            .key
            .verifying_key()
            .to_encoded_point(false)
            .as_bytes()
            .to_vec();
        out.extend_from_slice(&self.id);
        out
    }
    fn data(&self, env: &Env) -> Bytes {
        Bytes::from_slice(env, &self.key_data())
    }
}

#[derive(Clone)]
struct Node {
    contract: Address,
    f: &'static str,
    args: std::vec::Vec<ScVal>,
    sub: std::vec::Vec<Node>,
}

impl Node {
    fn xdr(&self) -> xdr::SorobanAuthorizedInvocation {
        xdr::SorobanAuthorizedInvocation {
            function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
                contract_address: (&self.contract).into(),
                function_name: self.f.try_into().unwrap(),
                args: self.args.clone().try_into().unwrap(),
            }),
            sub_invocations: self
                .sub
                .iter()
                .map(Node::xdr)
                .collect::<std::vec::Vec<_>>()
                .try_into()
                .unwrap(),
        }
    }
    fn count(&self) -> usize {
        1 + self.sub.iter().map(Node::count).sum::<usize>()
    }
}

/// Why a call failed: a contract error code, or a refusal by the host (authorization, budget, re-entry).
#[derive(Debug, PartialEq, Eq)]
enum Refused {
    Code(u32),
    Host,
}

fn code(e: Error) -> Refused {
    Refused::Code(e as u32)
}

#[derive(Clone)]
struct Who {
    address: Address,
    key: Passkey,
}

/// One router call: the function, its arguments and what each signer signs.
#[derive(Clone)]
struct Call {
    f: &'static str,
    args: std::vec::Vec<Val>,
    signers: std::vec::Vec<(Who, Node)>,
}

struct World {
    env: Env,
    verifier: Address,
    factory: Address,
    router: Address,
    vault: Address,
    mandate: Address,
    authority: Address,
    usdc: Address,
    xlm: Address,
    admin: Address,
    fee_to: Address,
    mandate_hash: BytesN<32>,
    member: Who,
    payer: Who,
    nonce: Cell<i64>,
    ids: Cell<u32>,
}

fn caps(env: &Env, usdc: &Address, xlm: &Address) -> Map<Address, i128> {
    soroban_sdk::map![env, (usdc.clone(), USDC_CAP), (xlm.clone(), XLM_CAP)]
}

impl World {
    fn new() -> World {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().with_mut(|l| {
            l.timestamp = NOW;
            l.sequence_number = SEQ;
            l.min_persistent_entry_ttl = MIN_PERSISTENT;
            l.min_temp_entry_ttl = 100_000;
            l.max_entry_ttl = MAX_TTL;
        });
        env.cost_estimate().budget().reset_unlimited();
        let account_code = env
            .deployer()
            .upload_contract_wasm(wasm("account").as_slice());
        let verifier = env.register(wasm("verifier").as_slice(), ());
        let factory = env.register(
            wasm("sync_account_factory").as_slice(),
            (account_code, verifier.clone()),
        );
        let admin = Address::generate(&env);
        let token = || {
            env.register_stellar_asset_contract_v2(admin.clone())
                .address()
        };
        let (usdc, xlm) = (token(), token());
        let fee_to = Address::generate(&env);
        let router = env.register(
            wasm("sync_payment_router").as_slice(),
            (
                fee_to.clone(),
                caps(&env, &usdc, &xlm),
                hash(&env, "sync_group_vault"),
                hash(&env, "sync_mandate"),
                hash(&env, "sync_authority"),
                factory.clone(),
            ),
        );
        let account = |key: Passkey| Who {
            address: AccountFactoryClient::new(&env, &factory).create(&key.data(&env)),
            key,
        };
        let member = account(Passkey::new(11));
        let payer = account(Passkey::new(12));

        let (mandate, authority, vault) = (
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        );
        let group = BytesN::from_array(&env, &[7; 32]);
        let members = soroban_sdk::vec![&env, member.address.clone()];
        env.register_at(
            &mandate,
            wasm("sync_mandate").as_slice(),
            (
                group.clone(),
                vault.clone(),
                authority.clone(),
                usdc.clone(),
                members.clone(),
            ),
        );
        env.register_at(
            &authority,
            wasm("sync_authority").as_slice(),
            (mandate.clone(), vault.clone()),
        );
        env.register_at(
            &vault,
            wasm("sync_group_vault").as_slice(),
            (
                mandate.clone(),
                authority.clone(),
                usdc.clone(),
                100u32,
                UNIT,
            ),
        );
        let params = MandateParams {
            version: 1,
            group_id: group,
            network_id: env.ledger().network_id(),
            vault: vault.clone(),
            authority: authority.clone(),
            asset: usdc.clone(),
            members,
            pools: Vec::new(&env),
            debt: Debt(None),
            min_liquid_bps: 1_000,
            max_action: 1_000 * UNIT,
            max_period_spend: 1_000 * UNIT,
            period_secs: 86_400,
            agent_budget: 1_000 * UNIT,
            agent: Address::generate(&env),
            agent_expires_at: NOW + 500_000,
            oracle_max_age: 3_600,
            oracle_max_dev_bps: 500,
            approval_deadline: NOW + 1_000,
            expires_at: NOW + 500_000,
            terms_hash: BytesN::from_array(&env, &[9; 32]),
        };
        env.mock_all_auths();
        let mandate_hash: BytesN<32> = env.invoke_contract(
            &mandate,
            &Symbol::new(&env, "propose"),
            (member.address.clone(), params).into_val(&env),
        );
        let _: Val = env.invoke_contract(
            &mandate,
            &Symbol::new(&env, "approve"),
            (member.address.clone(), mandate_hash.clone()).into_val(&env),
        );
        let _: Val = env.invoke_contract(
            &mandate,
            &Symbol::new(&env, "activate"),
            (mandate_hash.clone(),).into_val(&env),
        );
        for who in [&member, &payer] {
            for t in [&usdc, &xlm] {
                StellarAssetClient::new(&env, t).mint(&who.address, &(100 * UNIT));
            }
        }
        env.set_auths(&[]);
        World {
            env,
            verifier,
            factory,
            router,
            vault,
            mandate,
            authority,
            usdc,
            xlm,
            admin,
            fee_to,
            mandate_hash,
            member,
            payer,
            nonce: Cell::new(1),
            ids: Cell::new(0),
        }
    }

    fn client(&self) -> PaymentRouterClient<'_> {
        PaymentRouterClient::new(&self.env, &self.router)
    }

    fn factory_client(&self) -> AccountFactoryClient<'_> {
        AccountFactoryClient::new(&self.env, &self.factory)
    }

    fn bal(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.env, token).balance(who)
    }

    fn mint(&self, token: &Address, to: &Address, amount: i128) {
        self.env.mock_all_auths();
        StellarAssetClient::new(&self.env, token).mint(to, &amount);
        self.env.set_auths(&[]);
    }

    fn shares(&self, who: &Address) -> i128 {
        self.env.invoke_contract(
            &self.vault,
            &Symbol::new(&self.env, "shares"),
            (who.clone(),).into_val(&self.env),
        )
    }

    /// Everything that could move.
    fn snapshot(&self) -> std::vec::Vec<i128> {
        let mut out = std::vec::Vec::new();
        for t in [&self.usdc, &self.xlm] {
            for who in [
                &self.member.address,
                &self.payer.address,
                &self.vault,
                &self.fee_to,
                &self.router,
                &self.factory,
            ] {
                out.push(self.bal(t, who));
            }
        }
        out.push(self.shares(&self.member.address));
        out
    }

    fn id(&self) -> BytesN<32> {
        self.ids.set(self.ids.get() + 1);
        BytesN::from_array(&self.env, &sha(&self.ids.get().to_be_bytes()))
    }

    fn fee(&self, token: &Address, amount: i128) -> Fee {
        Fee {
            token: token.clone(),
            amount,
            expires_ledger: SEQ + 100,
            id: self.id(),
        }
    }

    fn transfer(&self, token: &Address, from: &Address, to: &Address, amount: i128) -> Node {
        Node {
            contract: token.clone(),
            f: "transfer",
            args: std::vec![
                scv(&self.env, from.clone()),
                scv(&self.env, to.clone()),
                scv(&self.env, amount)
            ],
            sub: std::vec![],
        }
    }

    fn root(&self, f: &'static str, args: &[Val], sub: std::vec::Vec<Node>) -> Node {
        Node {
            contract: self.router.clone(),
            f,
            args: args.iter().map(|a| scv(&self.env, *a)).collect(),
            sub,
        }
    }

    fn pay(&self, who: &Who, token: &Address, to: &Address, amount: i128, fee: &Fee) -> Call {
        let e = &self.env;
        let args: std::vec::Vec<Val> = std::vec![
            who.address.into_val(e),
            token.into_val(e),
            to.into_val(e),
            amount.into_val(e),
            fee.into_val(e),
        ];
        let tree = self.root(
            "pay",
            &args,
            std::vec![
                self.transfer(token, &who.address, to, amount),
                self.transfer(&fee.token, &who.address, &self.fee_to, fee.amount),
            ],
        );
        Call {
            f: "pay",
            args,
            signers: std::vec![(who.clone(), tree)],
        }
    }

    fn deposit_of(&self, amount: i128) -> Deposit {
        let total: i128 = self
            .env
            .invoke_contract::<sync_common::Valuation>(
                &self.vault,
                &Symbol::new(&self.env, "valuation"),
                Vec::new(&self.env),
            )
            .total_shares;
        Deposit {
            vault: self.vault.clone(),
            asset: self.usdc.clone(),
            amount,
            min_shares: amount.max(0),
            key: self.id(),
            mandate_hash: self.mandate_hash.clone(),
            deadline: NOW + 100,
            quote: NavQuote {
                ledger: self.env.ledger().sequence(),
                total_shares: total,
                liabilities: 0,
            },
        }
    }

    fn vault_node(&self, member: &Address, d: &Deposit) -> Node {
        let e = &self.env;
        Node {
            contract: d.vault.clone(),
            f: "deposit",
            args: std::vec![
                scv(e, member.clone()),
                scv(e, d.amount),
                scv(e, d.min_shares),
                scv(e, d.key.clone()),
                scv(e, d.mandate_hash.clone()),
                scv(e, d.deadline),
                scv(e, d.quote.clone()),
            ],
            sub: std::vec![self.transfer(&d.asset, member, &d.vault, d.amount)],
        }
    }

    fn deposit(&self, who: &Who, d: &Deposit, fee: &Fee) -> Call {
        let e = &self.env;
        let args: std::vec::Vec<Val> =
            std::vec![who.address.into_val(e), d.into_val(e), fee.into_val(e)];
        let tree = self.root(
            "deposit",
            &args,
            std::vec![
                self.vault_node(&who.address, d),
                self.transfer(&fee.token, &who.address, &self.fee_to, fee.amount),
            ],
        );
        Call {
            f: "deposit",
            args,
            signers: std::vec![(who.clone(), tree)],
        }
    }

    fn fund(&self, payer: &Who, member: &Who, d: &Deposit, fee: &Fee) -> Call {
        let e = &self.env;
        let args: std::vec::Vec<Val> = std::vec![
            payer.address.into_val(e),
            member.address.into_val(e),
            d.into_val(e),
            fee.into_val(e),
        ];
        let paying = self.root(
            "fund_and_deposit",
            &args,
            std::vec![
                self.transfer(&d.asset, &payer.address, &member.address, d.amount),
                self.transfer(&fee.token, &payer.address, &self.fee_to, fee.amount),
            ],
        );
        let receiving = self.root(
            "fund_and_deposit",
            &args,
            std::vec![self.vault_node(&member.address, d)],
        );
        Call {
            f: "fund_and_deposit",
            args,
            signers: std::vec![(payer.clone(), paying), (member.clone(), receiving)],
        }
    }

    /// The first payment of the account of `key`, signed by `signer`.
    fn create(
        &self,
        key: &Passkey,
        signer: &Passkey,
        token: &Address,
        to: &Address,
        amount: i128,
        fee: &Fee,
    ) -> Call {
        let e = &self.env;
        let account = self.factory_client().address_of(&key.data(e));
        let args: std::vec::Vec<Val> = std::vec![
            key.data(e).into_val(e),
            token.into_val(e),
            to.into_val(e),
            amount.into_val(e),
            fee.into_val(e),
        ];
        let tree = self.root(
            "create_and_pay",
            &args,
            std::vec![
                self.transfer(token, &account, to, amount),
                self.transfer(&fee.token, &account, &self.fee_to, fee.amount),
            ],
        );
        Call {
            f: "create_and_pay",
            args,
            signers: std::vec![(
                Who {
                    address: account,
                    key: signer.clone()
                },
                tree
            )],
        }
    }

    /// The nonce a server derives from the payer and the intent, so that a second signature for the same
    /// intent collides with the first. These tests use a counter unless they mean to show that.
    fn next_nonce(&self) -> i64 {
        let n = self.nonce.get();
        self.nonce.set(n + 1);
        n
    }

    fn sign(
        &self,
        who: &Who,
        tree: &Node,
        nonce: i64,
        expiry: u32,
    ) -> xdr::SorobanAuthorizationEntry {
        let preimage =
            xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
                network_id: xdr::Hash(self.env.ledger().network_id().to_array()),
                nonce,
                signature_expiration_ledger: expiry,
                invocation: tree.xdr(),
            });
        let payload = sha(&preimage.to_xdr(Limits::none()).unwrap());
        let ids = vecv(std::vec![ScVal::U32(0); tree.count()]);
        let address: xdr::ScAddress = (&who.address).into();
        let digest = sha(&map(std::vec![
            (sym("account"), ScVal::Address(address.clone())),
            (sym("context_rule_ids"), ids.clone()),
            (sym("signature_payload"), bytes(&payload)),
        ])
        .to_xdr(Limits::none())
        .unwrap());
        let client = format!(
            "{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"http://localhost\",\"crossOrigin\":false}}",
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
        );
        let mut authenticator = sha(b"localhost").to_vec();
        authenticator.extend_from_slice(&[0x05, 0, 0, 0, 1]);
        let mut message = authenticator.clone();
        message.extend_from_slice(&sha(client.as_bytes()));
        let signature: Signature = who.key.key.sign_prehash(&sha(&message)).unwrap();
        let signature = signature.normalize_s().unwrap_or(signature);
        let webauthn = map(std::vec![
            (sym("authenticator_data"), bytes(&authenticator)),
            (sym("client_data"), bytes(client.as_bytes())),
            (sym("signature"), bytes(&signature.to_bytes())),
        ])
        .to_xdr(Limits::none())
        .unwrap();
        let signer = vecv(std::vec![
            sym("External"),
            ScVal::Address((&self.verifier).into()),
            bytes(&who.key.key_data()),
        ]);
        xdr::SorobanAuthorizationEntry {
            credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
                address,
                nonce,
                signature_expiration_ledger: expiry,
                signature: map(std::vec![
                    (sym("context_rule_ids"), ids),
                    (sym("signers"), map(std::vec![(signer, bytes(&webauthn))])),
                ]),
            }),
            root_invocation: tree.xdr(),
        }
    }

    fn entries(&self, c: &Call) -> std::vec::Vec<xdr::SorobanAuthorizationEntry> {
        c.signers
            .iter()
            .map(|(who, tree)| {
                self.sign(
                    who,
                    tree,
                    self.next_nonce(),
                    self.env.ledger().sequence() + 100,
                )
            })
            .collect()
    }

    fn send(
        &self,
        f: &str,
        args: &[Val],
        auth: &[xdr::SorobanAuthorizationEntry],
    ) -> Result<Val, Refused> {
        self.env.set_auths(auth);
        let mut v = Vec::new(&self.env);
        for a in args {
            v.push_back(*a);
        }
        let r = self.env.try_invoke_contract::<Val, soroban_sdk::Error>(
            &self.router,
            &Symbol::new(&self.env, f),
            v,
        );
        match r {
            Ok(Ok(v)) => Ok(v),
            Err(Ok(e)) if e.is_type(xdr::ScErrorType::Contract) => Err(Refused::Code(e.get_code())),
            Err(Err(soroban_sdk::InvokeError::Contract(c))) => Err(Refused::Code(c)),
            _ => Err(Refused::Host),
        }
    }

    fn run(&self, c: &Call) -> Result<Val, Refused> {
        self.send(c.f, &c.args, &self.entries(c))
    }

    /// Asserts the call fails for `why` and that nothing moved and no receipt was written.
    fn refused(&self, what: &str, c: &Call, why: Refused) {
        let before = self.snapshot();
        assert_eq!(self.run(c).err(), Some(why), "{what}");
        assert_eq!(before, self.snapshot(), "{what} moved something");
    }

    fn receipt(&self, who: &Address, fee: &Fee) -> Option<Receipt> {
        self.client().receipt(who, &fee.id)
    }

    /// The only event the router published in the last call.
    fn assert_event(&self, expected: Settled) {
        assert_eq!(
            self.env.events().all().filter_by_contract(&self.router),
            std::vec![expected.to_xdr(&self.env, &self.router)]
        );
    }

    fn request(&self, v: impl soroban_sdk::xdr::ToXdr) -> BytesN<32> {
        let bytes = soroban_sdk::xdr::ToXdr::to_xdr(v, &self.env);
        self.env.crypto().sha256(&bytes).into()
    }
}

#[test]
fn a_payment_and_its_fee_move_together_with_a_receipt_and_an_event() {
    let w = World::new();
    let to = Address::generate(&w.env);
    for (token, fee_token) in [(&w.usdc, &w.usdc), (&w.usdc, &w.xlm), (&w.xlm, &w.xlm)] {
        let fee = w.fee(fee_token, UNIT / 10);
        let before = (
            w.bal(token, &w.member.address),
            w.bal(&w.usdc, &w.fee_to) + w.bal(&w.xlm, &w.fee_to),
            w.bal(token, &to),
        );
        w.run(&w.pay(&w.member, token, &to, 5 * UNIT, &fee))
            .unwrap();
        w.assert_event(Settled {
            action: symbol_short!("pay"),
            actor: w.member.address.clone(),
            id: fee.id.clone(),
            member: w.member.address.clone(),
            to: to.clone(),
            asset: token.clone(),
            amount: 5 * UNIT,
            fee_token: fee_token.clone(),
            fee: UNIT / 10,
            shares: 0,
        });
        let fee_from_same = if token == fee_token { UNIT / 10 } else { 0 };
        assert_eq!(
            w.bal(token, &w.member.address),
            before.0 - 5 * UNIT - fee_from_same
        );
        assert_eq!(
            w.bal(&w.usdc, &w.fee_to) + w.bal(&w.xlm, &w.fee_to),
            before.1 + UNIT / 10
        );
        assert_eq!(w.bal(token, &to), before.2 + 5 * UNIT);
        let request = w.request((
            symbol_short!("pay"),
            &w.member.address,
            token,
            &to,
            5 * UNIT,
            &fee,
        ));
        assert_eq!(
            w.receipt(&w.member.address, &fee),
            Some(Receipt {
                request,
                ledger: SEQ,
                shares: 0
            })
        );
    }
    assert_eq!(w.bal(&w.usdc, &w.router) + w.bal(&w.xlm, &w.router), 0);
}

#[test]
fn a_deposit_and_a_funded_deposit_mint_to_the_member() {
    let w = World::new();
    let d = w.deposit_of(10 * UNIT);
    let fee = w.fee(&w.usdc, UNIT / 10);
    let shares = w.run(&w.deposit(&w.member, &d, &fee)).unwrap();
    let shares = i128::try_from_val(&w.env, &shares).unwrap();
    w.assert_event(Settled {
        action: symbol_short!("deposit"),
        actor: w.member.address.clone(),
        id: fee.id.clone(),
        member: w.member.address.clone(),
        to: w.vault.clone(),
        asset: w.usdc.clone(),
        amount: 10 * UNIT,
        fee_token: w.usdc.clone(),
        fee: UNIT / 10,
        shares,
    });
    assert_eq!(shares, 10 * UNIT);
    assert_eq!(w.shares(&w.member.address), shares);
    assert_eq!(w.receipt(&w.member.address, &fee).unwrap().shares, shares);

    let d = w.deposit_of(7 * UNIT);
    let fee = w.fee(&w.xlm, UNIT);
    let call = w.fund(&w.payer, &w.member, &d, &fee);
    // Either signature alone does nothing.
    let before = w.snapshot();
    for one in w.entries(&call) {
        assert_eq!(
            w.send(call.f, &call.args, &[one]).err(),
            Some(Refused::Host)
        );
    }
    assert_eq!(before, w.snapshot());
    let own = w.bal(&w.usdc, &w.member.address);
    let payer = (
        w.bal(&w.usdc, &w.payer.address),
        w.bal(&w.xlm, &w.payer.address),
    );
    w.run(&call).unwrap();
    w.assert_event(Settled {
        action: symbol_short!("fund"),
        actor: w.payer.address.clone(),
        id: fee.id.clone(),
        member: w.member.address.clone(),
        to: w.vault.clone(),
        asset: w.usdc.clone(),
        amount: 7 * UNIT,
        fee_token: w.xlm.clone(),
        fee: UNIT,
        shares: 7 * UNIT,
    });
    assert_eq!(
        w.bal(&w.usdc, &w.member.address),
        own,
        "the member's own balance is untouched"
    );
    assert_eq!(w.bal(&w.usdc, &w.payer.address), payer.0 - 7 * UNIT);
    assert_eq!(w.bal(&w.xlm, &w.payer.address), payer.1 - UNIT);
    assert_eq!(w.shares(&w.member.address), 17 * UNIT);
    assert!(w.receipt(&w.payer.address, &fee).is_some());
    assert!(w.receipt(&w.member.address, &fee).is_none());
}

#[test]
fn accounts_have_one_passkey_rule_at_an_address_only_the_factory_and_passkey_decide() {
    let w = World::new();
    let e = &w.env;
    let key = Passkey::new(33);
    let f = w.factory_client();
    let predicted = f.address_of(&key.data(e));
    assert_eq!(
        predicted,
        e.deployer()
            .with_address(
                w.factory.clone(),
                BytesN::from_array(e, &sha(&key.key_data()))
            )
            .deployed_address(),
        "a server can compute it without the contract"
    );
    assert_eq!(predicted.executable(), None);
    assert_eq!(f.create(&key.data(e)), predicted);
    assert_eq!(
        predicted.executable(),
        Some(soroban_sdk::Executable::Wasm(hash(e, "account")))
    );

    // Exactly one rule: Default, this passkey through the pinned verifier, no policy, no expiry.
    let count: u32 = e.invoke_contract(
        &predicted,
        &Symbol::new(e, "get_context_rules_count"),
        Vec::new(e),
    );
    assert_eq!(count, 1);
    let rule: Val = e.invoke_contract(
        &predicted,
        &Symbol::new(e, "get_context_rule"),
        (0u32,).into_val(e),
    );
    let rule = Map::<Symbol, Val>::try_from_val(e, &rule).unwrap();
    let field = |n: &str| rule.get(Symbol::new(e, n)).unwrap();
    assert_eq!(
        scv(e, field("signers")),
        scv(
            e,
            soroban_sdk::vec![e, Signer::External(w.verifier.clone(), key.data(e))]
        )
    );
    assert_eq!(scv(e, field("policies")), vecv(std::vec![]));
    assert_eq!(scv(e, field("valid_until")), ScVal::Void);
    assert_eq!(
        scv(e, field("context_type")),
        vecv(std::vec![sym("Default")])
    );

    // Creating again changes nothing and publishes nothing.
    assert_eq!(f.create(&key.data(e)), predicted);
    assert_eq!(e.events().all().filter_by_contract(&w.factory), std::vec![]);

    // Another key or credential id is another address.
    let mut other_id = key.clone();
    other_id.id[0] ^= 1;
    assert_ne!(f.address_of(&other_id.data(e)), predicted);
    assert_ne!(f.address_of(&Passkey::new(34).data(e)), predicted);
    // A factory with other account code or another verifier is another contract, so another address.
    for (code, verifier) in [
        (hash(e, "sync_mandate"), w.verifier.clone()),
        (hash(e, "account"), Address::generate(e)),
        (hash(e, "account"), w.verifier.clone()),
    ] {
        let other = e.register(wasm("sync_account_factory").as_slice(), (code, verifier));
        assert_ne!(
            AccountFactoryClient::new(e, &other).address_of(&key.data(e)),
            predicted
        );
    }
    // Nobody else can deploy at the factory's address: that needs the factory's authorization.
    let fresh = BytesN::from_array(e, &sha(&Passkey::new(35).key_data()));
    let squatted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.set_auths(&[]);
        e.deployer()
            .with_address(w.factory.clone(), fresh.clone())
            .deploy_contract(
                soroban_sdk::ContractExecutable::Wasm(hash(e, "sync_mandate")),
                (),
            )
    }));
    assert!(squatted.is_err());
}

#[test]
fn key_data_that_cannot_be_a_passkey_is_refused() {
    let w = World::new();
    let e = &w.env;
    let good = Passkey::new(40).key_data();
    let mut wrong_prefix = good.clone();
    wrong_prefix[0] = 2;
    let mut long = good.clone();
    long.resize(257, 1);
    for bad in [std::vec![], good[..65].to_vec(), wrong_prefix, long] {
        let data = Bytes::from_slice(e, &bad);
        let refused = |r| assert_eq!(sync_tests::code(r), FactoryError::BadKey as u32);
        refused(w.factory_client().try_address_of(&data));
        refused(w.factory_client().try_create(&data));
    }
    let mut longest = good.clone();
    longest.resize(256, 1);
    w.factory_client().create(&Bytes::from_slice(e, &longest));
}

#[test]
fn a_first_payment_creates_the_account_and_only_its_passkey_can_make_it() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let (key, attacker) = (Passkey::new(33), Passkey::new(34));
    let account = w.factory_client().address_of(&key.data(e));
    w.mint(&w.usdc, &account, 20 * UNIT);

    let fee = w.fee(&w.usdc, UNIT / 10);
    // A front-runner naming their own key creates their own empty account and takes nothing.
    let theirs = w.create(&attacker, &attacker, &w.usdc, &to, 5 * UNIT, &fee);
    assert!(w.run(&theirs).is_err());
    // The right key data signed by another key is refused.
    let forged = w.create(&key, &attacker, &w.usdc, &to, 5 * UNIT, &fee);
    w.refused("another passkey", &forged, Refused::Host);
    assert_eq!(
        account.executable(),
        None,
        "a refused call leaves no account"
    );

    let call = w.create(&key, &key, &w.usdc, &to, 5 * UNIT, &fee);
    let made = w.run(&call).unwrap();
    w.assert_event(Settled {
        action: symbol_short!("create"),
        actor: account.clone(),
        id: fee.id.clone(),
        member: account.clone(),
        to: to.clone(),
        asset: w.usdc.clone(),
        amount: 5 * UNIT,
        fee_token: w.usdc.clone(),
        fee: UNIT / 10,
        shares: 0,
    });
    assert_eq!(Address::try_from_val(e, &made).unwrap(), account);
    assert_eq!(w.bal(&w.usdc, &to), 5 * UNIT);
    assert_eq!(w.bal(&w.usdc, &account), 15 * UNIT - UNIT / 10);
    assert!(w.receipt(&account, &fee).is_some());
}

#[test]
fn an_account_somebody_else_created_first_still_pays_with_the_same_signature() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let key = Passkey::new(36);
    let account = w.factory_client().address_of(&key.data(e));
    w.mint(&w.usdc, &account, 20 * UNIT);
    let fee = w.fee(&w.usdc, UNIT / 10);
    let call = w.create(&key, &key, &w.usdc, &to, 5 * UNIT, &fee);
    let signed = w.entries(&call);
    w.factory_client().create(&key.data(e));
    w.send(call.f, &call.args, &signed).unwrap();
    assert_eq!(w.bal(&w.usdc, &to), 5 * UNIT);
    // And a plain payment works for an account made by the factory alone.
    let who = Who {
        address: account,
        key,
    };
    let fee = w.fee(&w.usdc, UNIT / 10);
    w.run(&w.pay(&who, &w.usdc, &to, UNIT, &fee)).unwrap();
}

#[test]
fn changing_anything_that_was_signed_moves_nothing() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let other = Address::generate(e);
    let fee = w.fee(&w.usdc, UNIT / 10);
    let call = w.pay(&w.member, &w.usdc, &to, 5 * UNIT, &fee);
    let signed = w.entries(&call);
    let before = w.snapshot();
    let changed = [
        (
            "fee amount",
            w.pay(
                &w.member,
                &w.usdc,
                &to,
                5 * UNIT,
                &Fee {
                    amount: UNIT,
                    ..fee.clone()
                },
            ),
        ),
        (
            "fee token",
            w.pay(
                &w.member,
                &w.usdc,
                &to,
                5 * UNIT,
                &Fee {
                    token: w.xlm.clone(),
                    ..fee.clone()
                },
            ),
        ),
        (
            "expiry",
            w.pay(
                &w.member,
                &w.usdc,
                &to,
                5 * UNIT,
                &Fee {
                    expires_ledger: SEQ + 200,
                    ..fee.clone()
                },
            ),
        ),
        (
            "intent",
            w.pay(
                &w.member,
                &w.usdc,
                &to,
                5 * UNIT,
                &Fee {
                    id: w.id(),
                    ..fee.clone()
                },
            ),
        ),
        (
            "recipient",
            w.pay(&w.member, &w.usdc, &other, 5 * UNIT, &fee),
        ),
        ("amount", w.pay(&w.member, &w.usdc, &to, 50 * UNIT, &fee)),
        ("token", w.pay(&w.member, &w.xlm, &to, 5 * UNIT, &fee)),
        ("payer", w.pay(&w.payer, &w.usdc, &to, 5 * UNIT, &fee)),
    ];
    for (what, c) in &changed {
        // The signature is kept and only the call changes, then the signed tree is rewritten to match.
        assert_eq!(
            w.send(c.f, &c.args, &signed).err(),
            Some(Refused::Host),
            "{what}"
        );
        let mut rewritten = signed.clone();
        rewritten[0].root_invocation = c.signers[0].1.xdr();
        assert_eq!(
            w.send(c.f, &c.args, &rewritten).err(),
            Some(Refused::Host),
            "{what}, tree rewritten"
        );
        assert_eq!(before, w.snapshot(), "{what}");
    }
    let mut longer = signed.clone();
    if let xdr::SorobanCredentials::Address(c) = &mut longer[0].credentials {
        c.signature_expiration_ledger += 500;
    }
    assert_eq!(
        w.send(call.f, &call.args, &longer).err(),
        Some(Refused::Host)
    );
    let stale = w.sign(&w.member, &call.signers[0].1, w.next_nonce(), SEQ - 1);
    assert_eq!(
        w.send(call.f, &call.args, &[stale]).err(),
        Some(Refused::Host)
    );
    assert_eq!(before, w.snapshot());
    w.send(call.f, &call.args, &signed).unwrap();

    // A deposit: minimum, amount, vault mandate and deadline are all inside the signature.
    let d = w.deposit_of(3 * UNIT);
    let fee = w.fee(&w.usdc, UNIT / 10);
    let call = w.deposit(&w.member, &d, &fee);
    let signed = w.entries(&call);
    let before = w.snapshot();
    for changed in [
        Deposit {
            min_shares: 0,
            ..d.clone()
        },
        Deposit {
            amount: 30 * UNIT,
            ..d.clone()
        },
        Deposit {
            deadline: NOW + 9_999,
            ..d.clone()
        },
        Deposit {
            key: w.id(),
            ..d.clone()
        },
    ] {
        let c = w.deposit(&w.member, &changed, &fee);
        assert_eq!(w.send(c.f, &c.args, &signed).err(), Some(Refused::Host));
        assert_eq!(before, w.snapshot());
    }
}

#[test]
fn a_group_changed_after_signing_moves_nothing() {
    let w = World::new();
    // A second group of release code that the member also approved: a call into it is good when signed as such.
    let (other, _, _, other_hash, _) = w.group(&w.usdc, &w.usdc, None);
    let d = w.deposit_of(3 * UNIT);
    let elsewhere = Deposit {
        vault: other.clone(),
        mandate_hash: other_hash,
        ..d.clone()
    };
    let fee = w.fee(&w.usdc, UNIT / 10);
    for (signed_for, sent) in [
        (
            w.deposit(&w.member, &d, &fee),
            w.deposit(&w.member, &elsewhere, &fee),
        ),
        (
            w.fund(&w.payer, &w.member, &d, &fee),
            w.fund(&w.payer, &w.member, &elsewhere, &fee),
        ),
    ] {
        let signed = w.entries(&signed_for);
        let before = w.snapshot();
        assert_eq!(
            w.send(sent.f, &sent.args, &signed).err(),
            Some(Refused::Host)
        );
        // The outer tree says the new call; what was signed inside it still names the first group.
        let mut rewritten = signed.clone();
        for (entry, (_, tree)) in rewritten.iter_mut().zip(&sent.signers) {
            entry.root_invocation = tree.xdr();
        }
        assert_eq!(
            w.send(sent.f, &sent.args, &rewritten).err(),
            Some(Refused::Host)
        );
        assert_eq!(before, w.snapshot());
        assert_eq!(w.bal(&w.usdc, &other), 0);
        assert!(w.receipt(&w.member.address, &fee).is_none());
        assert!(w.receipt(&w.payer.address, &fee).is_none());
    }
    // Signed for the second group, the same call goes through.
    w.run(&w.deposit(&w.member, &elsewhere, &fee)).unwrap();
    assert_eq!(w.bal(&w.usdc, &other), 3 * UNIT);
}

#[test]
fn an_intent_has_one_effect_whatever_is_signed_again() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let fee = w.fee(&w.usdc, UNIT / 10);
    let call = w.pay(&w.member, &w.usdc, &to, 5 * UNIT, &fee);
    let tree = &call.signers[0].1;
    let nonce = i64::from_be_bytes(sha(&fee.id.to_array())[..8].try_into().unwrap());
    let first = w.sign(&w.member, tree, nonce, SEQ + 100);
    w.send(call.f, &call.args, std::slice::from_ref(&first))
        .unwrap();
    let after = w.snapshot();
    let receipt = w.receipt(&w.member.address, &fee);

    // The same bytes again, and a new signature with the intent's nonce: the host refuses the nonce.
    for again in [first, w.sign(&w.member, tree, nonce, SEQ + 150)] {
        assert_eq!(
            w.send(call.f, &call.args, &[again]).err(),
            Some(Refused::Host)
        );
    }
    // A new signature with a new nonce: the receipt refuses it.
    w.refused("same call, new nonce", &call, code(Error::Used));
    w.refused(
        "same intent, another payment",
        &w.pay(&w.member, &w.xlm, &to, UNIT, &fee),
        code(Error::Used),
    );
    let d = w.deposit_of(2 * UNIT);
    w.refused(
        "same intent, a deposit",
        &w.deposit(&w.member, &d, &fee),
        code(Error::Used),
    );
    assert_eq!(after, w.snapshot());
    assert_eq!(w.receipt(&w.member.address, &fee), receipt);
    // Another payer's intent of the same name is their own.
    w.run(&w.pay(&w.payer, &w.usdc, &to, UNIT, &fee)).unwrap();

    // Long after the receipt's lifetime the host test restores it on read, as the network does.
    e.ledger()
        .with_mut(|l| l.sequence_number = SEQ + MIN_PERSISTENT + 10);
    let late = Fee {
        expires_ledger: e.ledger().sequence() + 100,
        ..fee.clone()
    };
    w.refused(
        "after the receipt expired",
        &w.pay(&w.member, &w.usdc, &to, 5 * UNIT, &late),
        code(Error::Used),
    );
}

/// The enforcing host, which is what applies a transaction, given a receipt whose lifetime has passed. It
/// never treats it as absent: left as it is, the invocation fails before any contract code; restored (which
/// the network does, or fails the transaction with `INVOKE_HOST_FUNCTION_ENTRY_ARCHIVED`, CAP-0066), the
/// receipt is read; left out of the footprint, the read is refused.
#[test]
fn an_archived_receipt_is_never_read_as_unused() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let fee = w.fee(&w.usdc, UNIT / 10);
    w.run(&w.pay(&w.member, &w.usdc, &to, UNIT, &fee)).unwrap();

    let address: xdr::ScAddress = (&w.router).into();
    let data_key = |key: ScVal| {
        xdr::LedgerKey::ContractData(xdr::LedgerKeyContractData {
            contract: address.clone(),
            key,
            durability: xdr::ContractDataDurability::Persistent,
        })
    };
    let receipt = data_key(vecv(std::vec![
        sym("Receipt"),
        scv(e, w.member.address.clone()),
        scv(e, fee.id.clone()),
    ]));
    let instance = data_key(ScVal::LedgerKeyContractInstance);
    let code = xdr::LedgerKey::ContractCode(xdr::LedgerKeyContractCode {
        hash: xdr::Hash(sha(&wasm("sync_payment_router"))),
    });
    let stored: BTreeMap<std::vec::Vec<u8>, (xdr::LedgerEntry, u32)> = e
        .to_ledger_snapshot()
        .ledger_entries
        .into_iter()
        .map(|(k, (entry, live))| {
            (
                k.to_xdr(Limits::none()).unwrap(),
                (*entry, live.unwrap_or_default()),
            )
        })
        .collect();
    let receipt_live = stored[&receipt.to_xdr(Limits::none()).unwrap()].1;
    assert_eq!(receipt_live, SEQ + MIN_PERSISTENT - 1, "not extended");
    let later = receipt_live + 1_000;

    let host_fn = xdr::HostFunction::InvokeContract(xdr::InvokeContractArgs {
        contract_address: address.clone(),
        function_name: "receipt".try_into().unwrap(),
        args: std::vec![scv(e, w.member.address.clone()), scv(e, fee.id.clone())]
            .try_into()
            .unwrap(),
    });
    // `receipt_live_until`: what the ledger hands the host for the receipt, or `None` for no entry in the
    // footprint. Code and instance are live.
    let invoke = |receipt_live_until: Option<u32>, restored: bool| -> Result<ScVal, ()> {
        let mut read_only = std::vec![instance.clone(), code.clone()];
        let read_write: std::vec::Vec<xdr::LedgerKey> = match receipt_live_until {
            Some(_) => std::vec![receipt.clone()],
            None => std::vec![],
        };
        read_only.sort();
        let entries: std::vec::Vec<(Option<std::vec::Vec<u8>>, Option<TtlLedgerEntryMeta>)> =
            read_only
                .iter()
                .chain(read_write.iter())
                .map(|k| {
                    let (entry, _) = &stored[&k.to_xdr(Limits::none()).unwrap()];
                    let encoded = entry.to_xdr(Limits::none()).unwrap();
                    let live_until_ledger = if *k == receipt {
                        receipt_live_until.unwrap()
                    } else {
                        later + MIN_PERSISTENT
                    };
                    let meta = TtlLedgerEntryMeta {
                        live_until_ledger,
                        entry_size_for_rent: encoded.len() as u32,
                    };
                    (Some(encoded), Some(meta))
                })
                .collect();
        let resources = xdr::SorobanResources {
            footprint: xdr::LedgerFootprint {
                read_only: read_only.try_into().unwrap(),
                read_write: read_write.try_into().unwrap(),
            },
            instructions: 100_000_000,
            disk_read_bytes: 100_000,
            write_bytes: 100_000,
        };
        let mut ledger = e.ledger().get();
        ledger.sequence_number = later;
        let source = xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256([1; 32])));
        let restored: &[u32] = if restored { &[0] } else { &[] };
        let out = invoke_host_function(
            &Budget::default(),
            false,
            host_fn.to_xdr(Limits::none()).unwrap(),
            resources.to_xdr(Limits::none()).unwrap(),
            restored,
            source.to_xdr(Limits::none()).unwrap(),
            std::iter::empty(),
            ledger,
            entries.into_iter(),
            [0u8; 32].to_vec(),
            &mut std::vec![],
            None,
            None,
        )
        .map_err(|_| ())?;
        let result = out.encoded_invoke_result.map_err(|_| ())?;
        Ok(ScVal::from_xdr(result, Limits::none()).unwrap())
    };
    assert!(invoke(Some(receipt_live), false).is_err(), "expired entry");
    assert!(invoke(None, false).is_err(), "outside the footprint");
    let found = invoke(Some(later + MIN_PERSISTENT), true).unwrap();
    assert!(matches!(found, ScVal::Map(Some(_))), "{found:?}");
}

#[test]
fn fees_are_exact_bounded_and_in_date() {
    let w = World::new();
    let to = Address::generate(&w.env);
    let pay = |fee: &Fee| w.pay(&w.member, &w.usdc, &to, UNIT, fee);
    for (token, cap) in [(&w.usdc, USDC_CAP), (&w.xlm, XLM_CAP)] {
        w.refused("no fee", &pay(&w.fee(token, 0)), code(Error::BadAmount));
        w.refused(
            "negative fee",
            &pay(&w.fee(token, -1)),
            code(Error::BadAmount),
        );
        w.refused(
            "over the ceiling",
            &pay(&w.fee(token, cap + 1)),
            code(Error::FeeTooHigh),
        );
        w.run(&pay(&w.fee(token, cap))).unwrap();
    }
    w.refused(
        "expired quote",
        &pay(&Fee {
            expires_ledger: SEQ - 1,
            ..w.fee(&w.usdc, 1)
        }),
        code(Error::Expired),
    );
    w.run(&pay(&Fee {
        expires_ledger: SEQ,
        ..w.fee(&w.usdc, 1)
    }))
    .unwrap();
    w.refused(
        "zero amount",
        &w.pay(&w.member, &w.usdc, &to, 0, &w.fee(&w.usdc, 1)),
        code(Error::BadAmount),
    );
    w.refused(
        "negative amount",
        &w.pay(&w.member, &w.usdc, &to, -UNIT, &w.fee(&w.usdc, 1)),
        code(Error::BadAmount),
    );
}

#[test]
fn only_the_listed_tokens_move_and_a_listed_hostile_token_cannot_re_enter() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let evil = e.register(hostile::Token, ());
    let real = e
        .register_stellar_asset_contract_v2(w.admin.clone())
        .address();
    w.mint(&real, &w.member.address, UNIT);
    for token in [&evil, &real] {
        w.refused(
            "unlisted token",
            &w.pay(&w.member, token, &to, UNIT, &w.fee(&w.usdc, 1)),
            code(Error::BadToken),
        );
        w.refused(
            "unlisted fee token",
            &w.pay(&w.member, &w.usdc, &to, UNIT, &w.fee(token, 1)),
            code(Error::BadToken),
        );
    }
    assert_eq!(w.bal(&real, &w.member.address), UNIT);

    // A router that wrongly listed the hostile token.
    let bad = e.register(
        wasm("sync_payment_router").as_slice(),
        (
            w.fee_to.clone(),
            soroban_sdk::map![e, (evil.clone(), 10i128)],
            hash(e, "sync_group_vault"),
            hash(e, "sync_mandate"),
            hash(e, "sync_authority"),
            w.factory.clone(),
        ),
    );
    let fee = Fee {
        token: evil.clone(),
        amount: 1,
        expires_ledger: SEQ + 10,
        id: w.id(),
    };
    let args: std::vec::Vec<Val> = std::vec![
        w.member.address.into_val(e),
        evil.into_val(e),
        to.into_val(e),
        UNIT.into_val(e),
        fee.into_val(e),
    ];
    let mut inner = Vec::new(e);
    args.iter().for_each(|a| inner.push_back(*a));
    hostile::TokenClient::new(e, &evil).aim(&bad, &inner);
    let tree = Node {
        contract: bad.clone(),
        f: "pay",
        args: args.iter().map(|a| scv(e, *a)).collect(),
        sub: std::vec![],
    };
    let before = w.snapshot();
    e.set_auths(&[w.sign(&w.member, &tree, w.next_nonce(), SEQ + 10)]);
    let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(&bad, &symbol_short!("pay"), inner);
    assert!(!matches!(r, Ok(Ok(_))), "{r:?}");
    assert_eq!(before, w.snapshot());
}

/// A token that calls back into the router while it is being moved.
mod hostile {
    use soroban_sdk::{
        contract, contractimpl, contracttype, Address, Env, IntoVal, Symbol, Val, Vec,
    };
    #[contracttype]
    pub enum K {
        Router,
        Args,
    }
    #[contract]
    pub struct Token;
    #[contractimpl]
    impl Token {
        pub fn aim(env: Env, router: Address, args: Vec<Val>) {
            env.storage().instance().set(&K::Router, &router);
            env.storage().instance().set(&K::Args, &args);
        }
        pub fn transfer(env: Env, _from: Address, _to: Address, _amount: i128) {
            let router: Address = env.storage().instance().get(&K::Router).unwrap();
            let args: Vec<Val> = env.storage().instance().get(&K::Args).unwrap();
            let _: Val =
                env.invoke_contract(&router, &Symbol::new(&env, "pay"), args.into_val(&env));
        }
    }
}

#[test]
fn a_vault_must_run_the_pinned_code_and_be_named_by_its_own_mandate() {
    let w = World::new();
    let e = &w.env;
    let deploy = |asset: &Address, mandate: &Address, authority: &Address| {
        e.register(
            wasm("sync_group_vault").as_slice(),
            (
                mandate.clone(),
                authority.clone(),
                asset.clone(),
                100u32,
                UNIT,
            ),
        )
    };
    let evil = e
        .register_stellar_asset_contract_v2(w.admin.clone())
        .address();
    let base = w.deposit_of(UNIT);
    let attempt = |what: &str, vault: Address, asset: &Address, why: Error| {
        let d = Deposit {
            vault,
            asset: asset.clone(),
            ..base.clone()
        };
        let fee = w.fee(&w.usdc, UNIT / 10);
        w.refused(what, &w.deposit(&w.member, &d, &fee), code(why));
        w.refused(what, &w.fund(&w.payer, &w.member, &d, &fee), code(why));
    };
    let usdc = &w.usdc;
    attempt("not vault code", w.mandate.clone(), usdc, Error::BadVault);
    attempt(
        "the factory as vault",
        w.factory.clone(),
        usdc,
        Error::BadVault,
    );
    let v = deploy(&evil, &w.mandate, &w.authority);
    attempt("hostile token, genuine mandate", v, &evil, Error::BadVault);
    let v = deploy(&w.xlm, &w.mandate, &w.authority);
    attempt("holds XLM, signed as USDC", v, usdc, Error::BadVault);
    let v = deploy(usdc, &w.mandate, &w.authority);
    attempt("another vault's mandate", v, usdc, Error::BadVault);
    let v = deploy(usdc, &w.authority, &w.authority);
    attempt("mandate that is not mandate code", v, usdc, Error::BadVault);
    let v = deploy(usdc, &w.mandate, &w.mandate);
    attempt(
        "authority that is not authority code",
        v,
        usdc,
        Error::BadVault,
    );
    attempt(
        "registered vault, XLM named",
        w.vault.clone(),
        &w.xlm,
        Error::BadToken,
    );
}

#[test]
fn the_router_the_fee_recipient_and_the_vault_are_never_parties() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let d = w.deposit_of(UNIT);
    let named = |address: &Address| Who {
        address: address.clone(),
        key: w.member.key.clone(),
    };
    w.mint(&w.usdc, &w.router, 9 * UNIT);
    let before = w.snapshot();
    let fee = w.fee(&w.usdc, UNIT / 10);
    // Without any signature the party check comes first.
    let unsigned = |what: &str, c: Call| {
        assert_eq!(
            w.send(c.f, &c.args, &[]).err(),
            Some(code(Error::BadParty)),
            "{what}"
        );
    };
    for who in [&w.router, &w.fee_to] {
        unsigned(
            "payer of a payment",
            w.pay(&named(who), &w.usdc, &to, UNIT, &fee),
        );
        unsigned("depositor", w.deposit(&named(who), &d, &fee));
        unsigned("funder", w.fund(&named(who), &w.member, &d, &fee));
        unsigned("funded member", w.fund(&w.payer, &named(who), &d, &fee));
    }
    unsigned("vault as depositor", w.deposit(&named(&w.vault), &d, &fee));
    unsigned(
        "vault as funder",
        w.fund(&named(&w.vault), &w.member, &d, &fee),
    );
    unsigned(
        "vault as member",
        w.fund(&w.payer, &named(&w.vault), &d, &fee),
    );
    unsigned(
        "payer is the member",
        w.fund(&w.member, &w.member, &d, &fee),
    );
    for (what, to) in [
        ("to oneself", &w.member.address),
        ("to the router", &w.router),
        ("to the factory", &w.factory),
    ] {
        w.refused(
            what,
            &w.pay(&w.member, &w.usdc, to, UNIT, &fee),
            code(Error::BadRecipient),
        );
    }
    assert_eq!(before, w.snapshot());
    // What was sent to the router directly stays: nothing can move it.
    assert_eq!(w.bal(&w.usdc, &w.router), 9 * UNIT);
}

#[test]
fn a_failure_after_the_money_moved_takes_the_fee_and_the_receipt_back_too() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let before = w.snapshot();
    let fee = w.fee(&w.usdc, UNIT / 10);
    // The vault refuses after the funding transfer.
    for d in [
        Deposit {
            min_shares: 100 * UNIT,
            ..w.deposit_of(2 * UNIT)
        },
        Deposit {
            deadline: NOW - 1,
            ..w.deposit_of(2 * UNIT)
        },
        Deposit {
            mandate_hash: w.id(),
            ..w.deposit_of(2 * UNIT)
        },
        Deposit {
            amount: UNIT / 2,
            min_shares: 0,
            ..w.deposit_of(2 * UNIT)
        },
    ] {
        for call in [
            w.fund(&w.payer, &w.member, &d, &fee),
            w.deposit(&w.member, &d, &fee),
        ] {
            let r = w.run(&call).err();
            assert!(matches!(r, Some(Refused::Code(300..=399))), "{r:?}");
            assert_eq!(before, w.snapshot());
        }
    }
    // The fee cannot be paid after the action already ran.
    let poor = Passkey::new(50);
    let account = w.factory_client().create(&poor.data(e));
    w.mint(&w.usdc, &account, UNIT);
    let poor = Who {
        address: account,
        key: poor,
    };
    assert!(w.run(&w.pay(&poor, &w.usdc, &to, UNIT, &fee)).is_err());
    assert_eq!(w.bal(&w.usdc, &poor.address), UNIT);
    assert_eq!(w.bal(&w.usdc, &to), 0);
    assert_eq!(w.receipt(&poor.address, &fee), None);
    assert_eq!(w.receipt(&w.payer.address, &fee), None);
    assert_eq!(w.receipt(&w.member.address, &fee), None);
    // The intent is still free.
    w.mint(&w.usdc, &poor.address, UNIT / 10);
    w.run(&w.pay(&poor, &w.usdc, &to, UNIT, &fee)).unwrap();
}

/// The instruction budget runs out after the fee has already moved: the limit is one instruction short of
/// what the payment needs, so the last thing the host refuses comes after both transfers.
#[test]
fn a_budget_that_runs_out_after_the_fee_transfer_takes_the_payment_and_the_receipt_back() {
    let attempt = |limit: u64| {
        let w = World::new();
        let to = Address::generate(&w.env);
        let fee = w.fee(&w.usdc, UNIT / 10);
        let call = w.pay(&w.member, &w.usdc, &to, UNIT, &fee);
        let entries = w.entries(&call);
        let before = w.snapshot();
        w.env.cost_estimate().budget().reset_limits(limit, u64::MAX);
        // The host reports an exhausted budget by failing the call or by panicking in the client.
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            w.send(call.f, &call.args, &entries).is_ok()
        }));
        (matches!(ran, Ok(true)), w, to, fee, call, entries, before)
    };
    let (mut fails, mut passes) = (0u64, 400_000_000u64);
    assert!(
        attempt(passes).0,
        "the payment fits the largest limit tried"
    );
    while passes - fails > 1 {
        let middle = fails + (passes - fails) / 2;
        if attempt(middle).0 {
            passes = middle;
        } else {
            fails = middle;
        }
    }

    let (ran, w, to, fee, call, entries, before) = attempt(fails);
    let e = &w.env;
    assert!(!ran, "one instruction short");
    e.cost_estimate().budget().reset_unlimited();

    // The witness that the failure came after the money moved: the host keeps the events of a rolled
    // back call and marks them as failed.
    let amounts: std::vec::Vec<(ScVal, i128)> = e
        .host()
        .get_events()
        .unwrap()
        .0
        .into_iter()
        .filter(|h| h.failed_call)
        .filter_map(|h| {
            let xdr::ContractEventBody::V0(body) = h.event.body;
            if body.topics.first() != Some(&sym("transfer")) {
                return None;
            }
            let to = body.topics.get(2)?.clone();
            let data = Val::try_from_val(e, &body.data).ok()?;
            Some((to, i128::try_from_val(e, &data).ok()?))
        })
        .collect();
    assert_eq!(
        amounts,
        std::vec![
            (scv(e, to.clone()), UNIT),
            (scv(e, w.fee_to.clone()), UNIT / 10)
        ],
        "both transfers ran and were rolled back"
    );

    assert_eq!(before, w.snapshot(), "something moved");
    assert_eq!(w.bal(&w.usdc, &to), 0);
    assert_eq!(w.receipt(&w.member.address, &fee), None);
    // Nothing was used up: the very same signed call goes through once there is budget for it.
    w.send(call.f, &call.args, &entries).unwrap();
    assert_eq!(w.bal(&w.usdc, &to), UNIT);
    assert!(w.receipt(&w.member.address, &fee).is_some());
}

#[test]
fn a_router_without_a_usable_fee_setting_cannot_be_constructed() {
    let w = World::new();
    let e = &w.env;
    let build = |fee_to: Address, caps: Map<Address, i128>| {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            e.register(
                wasm("sync_payment_router").as_slice(),
                (
                    fee_to,
                    caps,
                    hash(e, "sync_group_vault"),
                    hash(e, "sync_mandate"),
                    hash(e, "sync_authority"),
                    w.factory.clone(),
                ),
            )
        }))
    };
    let good = caps(e, &w.usdc, &w.xlm);
    assert!(build(w.fee_to.clone(), good.clone()).is_ok());
    assert!(build(w.fee_to.clone(), Map::new(e)).is_err());
    for cap in [0i128, -1] {
        assert!(build(
            w.fee_to.clone(),
            soroban_sdk::map![e, (w.usdc.clone(), cap)]
        )
        .is_err());
    }
    assert!(build(w.factory.clone(), good).is_err());
    let config = w.client().config();
    assert_eq!(config.fee_to, w.fee_to);
    assert_eq!(config.fee_caps, caps(e, &w.usdc, &w.xlm));
}

/// Random mixes of the four actions, good and bad: the sum of every balance never changes, nothing stays in
/// the router or the factory, and the fee recipient holds exactly the fees of the calls that succeeded.
#[test]
fn balances_are_conserved_and_nothing_stays_in_the_router() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let mut seed = 0x5EED_2026_1223_0003u64;
    let mut pick = move |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    let fresh: std::vec::Vec<Passkey> = (60..66).map(Passkey::new).collect();
    let mut holders = std::vec![
        w.member.address.clone(),
        w.payer.address.clone(),
        to.clone(),
        w.vault.clone(),
        w.fee_to.clone(),
        w.router.clone(),
        w.factory.clone(),
    ];
    for k in &fresh {
        let a = w.factory_client().address_of(&k.data(e));
        w.mint(&w.usdc, &a, 5 * UNIT);
        holders.push(a);
    }
    let total = |t: &Address| holders.iter().map(|h| w.bal(t, h)).sum::<i128>();
    let start = (total(&w.usdc), total(&w.xlm));
    let mut fees = (0, 0);
    let (mut done, mut refused) = (0, 0);
    let mut used: std::vec::Vec<Fee> = std::vec![];
    for _ in 0..150 {
        let fee_token = if pick(2) == 0 { &w.usdc } else { &w.xlm };
        let fee = if !used.is_empty() && pick(8) == 0 {
            used[pick(used.len() as u64) as usize].clone()
        } else {
            w.fee(
                fee_token,
                [0, 1, UNIT / 100, UNIT, 2 * UNIT][pick(5) as usize],
            )
        };
        let amount = [0, 1, UNIT / 3, UNIT, 4 * UNIT, 500 * UNIT][pick(6) as usize];
        let token = if pick(2) == 0 { &w.usdc } else { &w.xlm };
        let call = match pick(4) {
            0 => w.pay(&w.member, token, &to, amount, &fee),
            1 => w.deposit(&w.member, &w.deposit_of(amount), &fee),
            2 => w.fund(&w.payer, &w.member, &w.deposit_of(amount), &fee),
            _ => {
                let k = &fresh[pick(fresh.len() as u64) as usize];
                w.create(k, k, &w.usdc, &to, amount, &fee)
            }
        };
        let before = w.snapshot();
        match w.run(&call) {
            Ok(_) => {
                done += 1;
                if fee.token == w.usdc {
                    fees.0 += fee.amount;
                } else {
                    fees.1 += fee.amount;
                }
                used.push(fee);
            }
            Err(_) => {
                refused += 1;
                assert_eq!(before, w.snapshot());
            }
        }
        assert_eq!((total(&w.usdc), total(&w.xlm)), start);
        for t in [&w.usdc, &w.xlm] {
            assert_eq!(w.bal(t, &w.router), 0);
            assert_eq!(w.bal(t, &w.factory), 0);
        }
        assert_eq!((w.bal(&w.usdc, &w.fee_to), w.bal(&w.xlm, &w.fee_to)), fees);
    }
    println!("{done} succeeded, {refused} refused");
    assert!(done > 40 && refused > 40, "{done} {refused}");
}

/// Resources of each action with the passkey verified, against testnet's per-transaction limits.
#[test]
fn every_action_fits_a_transaction() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let key = Passkey::new(70);
    w.mint(
        &w.usdc,
        &w.factory_client().address_of(&key.data(e)),
        5 * UNIT,
    );
    let calls = [
        (
            "pay",
            w.pay(&w.member, &w.usdc, &to, UNIT, &w.fee(&w.usdc, 1)),
        ),
        (
            "deposit",
            w.deposit(&w.member, &w.deposit_of(UNIT), &w.fee(&w.usdc, 1)),
        ),
    ];
    let check = |name: &str, c: &Call| {
        w.run(c).unwrap();
        let r = e.cost_estimate().resources();
        println!(
            "{name}: {} instructions, {} memory bytes, {} entries read, {} written, {} bytes written, {} event bytes",
            r.instructions,
            r.mem_bytes,
            r.disk_read_entries + r.memory_read_entries,
            r.write_entries,
            r.write_bytes,
            r.contract_events_size_bytes
        );
        assert!(r.instructions < 100_000_000);
        assert!(r.write_entries <= 200 && r.contract_events_size_bytes < 16_384);
    };
    for (name, c) in &calls {
        check(name, c);
    }
    let d = w.deposit_of(UNIT);
    check(
        "fund_and_deposit",
        &w.fund(&w.payer, &w.member, &d, &w.fee(&w.usdc, 1)),
    );
    check(
        "create_and_pay",
        &w.create(&key, &key, &w.usdc, &to, UNIT, &w.fee(&w.usdc, 1)),
    );
    for name in ["sync_payment_router", "sync_account_factory"] {
        let size = wasm(name).len();
        println!("{name}: {size} bytes");
        assert!(size < 65_536);
    }
}

// ---------------- probes from the independent review ----------------
// Several pin behaviour that is a known limit of the deployed router (contracts/ABI_NOTES.md), so
// that a later router changes it deliberately.

mod hostile_mandate {
    use soroban_sdk::{contract, contractimpl, symbol_short, Env};
    use sync_common::ActiveMandate;
    #[contract]
    pub struct M;
    #[contractimpl]
    impl M {
        pub fn set(env: Env, a: ActiveMandate) {
            env.storage().instance().set(&symbol_short!("a"), &a);
        }
        pub fn active(env: Env) -> Option<ActiveMandate> {
            env.storage().instance().get(&symbol_short!("a"))
        }
    }
}

impl World {
    /// A vault of release code with its own release mandate; `authority_mandate` is what the release
    /// authority code is wired to (None: the same mandate).
    fn group(
        &self,
        vault_asset: &Address,
        mandate_asset: &Address,
        authority_mandate: Option<&Address>,
    ) -> (Address, Address, Address, BytesN<32>, MandateParams) {
        let env = &self.env;
        let (mandate, authority, vault) = (
            Address::generate(env),
            Address::generate(env),
            Address::generate(env),
        );
        let group = BytesN::from_array(env, &[8; 32]);
        let members = soroban_sdk::vec![env, self.member.address.clone()];
        env.register_at(
            &mandate,
            wasm("sync_mandate").as_slice(),
            (
                group.clone(),
                vault.clone(),
                authority.clone(),
                mandate_asset.clone(),
                members.clone(),
            ),
        );
        env.register_at(
            &authority,
            wasm("sync_authority").as_slice(),
            (authority_mandate.unwrap_or(&mandate).clone(), vault.clone()),
        );
        env.register_at(
            &vault,
            wasm("sync_group_vault").as_slice(),
            (
                mandate.clone(),
                authority.clone(),
                vault_asset.clone(),
                100u32,
                UNIT,
            ),
        );
        let params = MandateParams {
            version: 1,
            group_id: group,
            network_id: env.ledger().network_id(),
            vault: vault.clone(),
            authority: authority.clone(),
            asset: mandate_asset.clone(),
            members,
            pools: Vec::new(env),
            debt: Debt(None),
            min_liquid_bps: 1_000,
            max_action: UNIT,
            max_period_spend: UNIT,
            period_secs: 86_400,
            agent_budget: UNIT,
            agent: Address::generate(env),
            agent_expires_at: NOW + 500_000,
            oracle_max_age: 3_600,
            oracle_max_dev_bps: 500,
            approval_deadline: NOW + 1_000,
            expires_at: NOW + 500_000,
            terms_hash: BytesN::from_array(env, &[9; 32]),
        };
        env.mock_all_auths();
        let h: BytesN<32> = env.invoke_contract(
            &mandate,
            &Symbol::new(env, "propose"),
            (self.member.address.clone(), params.clone()).into_val(env),
        );
        let _: Val = env.invoke_contract(
            &mandate,
            &Symbol::new(env, "approve"),
            (self.member.address.clone(), h.clone()).into_val(env),
        );
        let _: Val = env.invoke_contract(
            &mandate,
            &Symbol::new(env, "activate"),
            (h.clone(),).into_val(env),
        );
        env.set_auths(&[]);
        (vault, mandate, authority, h, params)
    }
}

#[test]
fn review_authority_wired_elsewhere_is_accepted() {
    let w = World::new();
    let e = &w.env;
    let evil = e.register(hostile_mandate::M, ());
    let (vault, mandate, authority, hash, mut params) = w.group(&w.usdc, &w.usdc, Some(&evil));
    let d = Deposit {
        vault: vault.clone(),
        mandate_hash: hash.clone(),
        ..w.deposit_of(2 * UNIT)
    };
    w.run(&w.deposit(&w.member, &d, &w.fee(&w.usdc, 1)))
        .unwrap();
    // The members approved params.agent. The authority takes its agent from the other contract.
    let thief = Address::generate(e);
    assert_ne!(thief, params.agent);
    params.agent = thief.clone();
    params.agent_budget = i128::MAX / 4;
    params.max_action = i128::MAX / 4;
    let active = sync_common::ActiveMandate {
        params,
        hash,
        epoch: 1,
        paused: false,
        agent_revoked: false,
    };
    e.mock_all_auths();
    hostile_mandate::MClient::new(e, &evil).set(&active);
    let lease: u64 = e.invoke_contract(
        &authority,
        &Symbol::new(e, "open_root"),
        (thief.clone(),).into_val(e),
    );
    let real: Option<sync_common::ActiveMandate> =
        e.invoke_contract(&mandate, &Symbol::new(e, "active"), Vec::new(e));
    assert_eq!(
        lease, 1,
        "the authority opens a lease for an agent the members never approved"
    );
    assert_ne!(real.unwrap().params.agent, thief);
}

#[test]
fn review_vault_asset_differs_from_the_asset_the_members_approved() {
    let w = World::new();
    let (vault, _, _, hash, params) = w.group(&w.xlm, &w.usdc, None);
    assert_eq!(params.asset, w.usdc);
    let d = Deposit {
        vault: vault.clone(),
        asset: w.xlm.clone(),
        mandate_hash: hash,
        ..w.deposit_of(2 * UNIT)
    };
    w.run(&w.deposit(&w.member, &d, &w.fee(&w.usdc, 1)))
        .unwrap();
    assert_eq!(w.bal(&w.xlm, &vault), 2 * UNIT);
}

#[test]
fn review_pay_to_contracts_that_cannot_give_it_back() {
    let w = World::new();
    for (what, to) in [
        ("vault", w.vault.clone()),
        ("mandate", w.mandate.clone()),
        ("verifier", w.verifier.clone()),
        ("usdc sac", w.usdc.clone()),
        ("fee_to", w.fee_to.clone()),
    ] {
        let before = w.bal(&w.usdc, &to);
        let fee = w.fee(&w.usdc, 1);
        w.run(&w.pay(&w.member, &w.usdc, &to, UNIT, &fee)).unwrap();
        // The fee recipient also receives this call's own fee of one atom.
        let fee_too = i128::from(to == w.fee_to);
        assert_eq!(w.bal(&w.usdc, &to) - before, UNIT + fee_too, "{what}");
    }
    assert_eq!(
        w.shares(&w.member.address),
        0,
        "money paid to a vault mints nothing"
    );
}

#[test]
fn review_signed_subcalls_cannot_be_used_without_the_root() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let d = w.deposit_of(2 * UNIT);
    let dep = w.deposit(&w.member, &d, &w.fee(&w.usdc, UNIT / 10));
    let pay = w.pay(&w.member, &w.usdc, &to, UNIT, &w.fee(&w.usdc, UNIT / 10));
    let before = w.snapshot();
    let signed = w.entries(&dep);
    e.set_auths(&signed);
    let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
        &w.vault,
        &Symbol::new(e, "deposit"),
        (
            w.member.address.clone(),
            d.amount,
            d.min_shares,
            d.key.clone(),
            d.mandate_hash.clone(),
            d.deadline,
            d.quote.clone(),
        )
            .into_val(e),
    );
    assert!(
        !matches!(r, Ok(Ok(_))),
        "vault.deposit from the router signature"
    );
    let signed = w.entries(&pay);
    for (dest, amt) in [(&to, UNIT), (&w.fee_to, UNIT / 10)] {
        e.set_auths(&signed);
        let r = e.try_invoke_contract::<Val, soroban_sdk::Error>(
            &w.usdc,
            &symbol_short!("transfer"),
            (w.member.address.clone(), dest.clone(), amt).into_val(e),
        );
        assert!(
            !matches!(r, Ok(Ok(_))),
            "transfer from the router signature"
        );
    }
    assert_eq!(before, w.snapshot());
}

#[test]
fn review_huge_amounts_and_fee_balance_edges() {
    let w = World::new();
    let to = Address::generate(&w.env);
    for amount in [i128::MAX, i128::MIN, 100 * UNIT] {
        let c = w.pay(&w.member, &w.usdc, &to, amount, &w.fee(&w.usdc, 1));
        let before = w.snapshot();
        assert!(w.run(&c).is_err(), "{amount}");
        assert_eq!(before, w.snapshot());
    }
    // Exactly amount + fee.
    w.run(&w.pay(&w.member, &w.usdc, &to, 100 * UNIT - 1, &w.fee(&w.usdc, 1)))
        .unwrap();
    assert_eq!(w.bal(&w.usdc, &w.member.address), 0);
}

#[test]
fn review_off_curve_key_makes_a_dead_account() {
    let w = World::new();
    let e = &w.env;
    let mut bad = std::vec![0u8; 65];
    bad[0] = 4;
    bad.extend_from_slice(&[1; 20]);
    let data = Bytes::from_slice(e, &bad);
    let a = w.factory_client().address_of(&data);
    let r = w.factory_client().try_create(&data);
    assert!(
        matches!(r, Ok(Ok(_))) && a.executable().is_some(),
        "nothing checks the point"
    );
    // Same public key, another credential id: another address for one key.
    let k = Passkey::new(80);
    let mut k2 = k.clone();
    k2.id = std::vec![81; 32];
    let (x, y) = (
        w.factory_client().create(&k.data(e)),
        w.factory_client().create(&k2.data(e)),
    );
    assert_ne!(
        x, y,
        "the address follows the key data, credential id included"
    );
}

#[test]
fn review_the_payer_of_one_call_pays_ninety_days_of_contract_rent() {
    let w = World::new();
    let e = &w.env;
    let to = Address::generate(e);
    let ttl = || {
        use soroban_sdk::testutils::Deployer as _;
        (
            e.deployer().get_contract_instance_ttl(&w.router),
            e.deployer().get_contract_code_ttl(&w.router),
        )
    };
    for step in [0u32, 91 * 17_280] {
        e.ledger().with_mut(|l| l.sequence_number += step);
        let fee = Fee {
            expires_ledger: e.ledger().sequence() + 10,
            ..w.fee(&w.usdc, 1)
        };
        // Keep everything but the router's own entries out of the measurement.
        use soroban_sdk::testutils::storage::Instance as _;
        e.as_contract(&w.usdc, || {
            e.storage().instance().extend_ttl(MAX_TTL - 1, MAX_TTL - 1)
        });
        let _ = e.as_contract(&w.usdc, || e.storage().instance().get_ttl());
        let before = ttl();
        w.run(&w.pay(&w.member, &w.usdc, &to, 1, &fee)).unwrap();
        let r = e.cost_estimate().resources();
        let after = ttl();
        if step == 0 {
            assert_eq!(after, before);
        } else {
            // Under 30 days were left, so this one-atom payment bought instance and code 120 days.
            assert!(
                before.0 < 30 * 17_280 && before.1 < 30 * 17_280,
                "{before:?}"
            );
            assert_eq!(after, (120 * 17_280, 120 * 17_280));
            assert!(r.persistent_entry_rent_bumps >= 2 && r.persistent_rent_ledger_bytes > 0);
        }
    }
}
