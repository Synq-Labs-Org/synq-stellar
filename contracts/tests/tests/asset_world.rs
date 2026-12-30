//! The asset vault, mandate and authority with real tokens, the fixture Blend pool and fixture price
//! feeds. Names ("alice", "p", "mandate-1") are those of the shared model vectors. Not chain evidence.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

use asset_common::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::TryFromVal as _;
use soroban_sdk::{
    contract, contractimpl, token, Address, BytesN, Env, Executable, InvokeError, Symbol, Vec, I256,
};
use sync_asset_authority::{AssetAuthority, AssetAuthorityClient};
use sync_asset_mandate::{AssetMandate, AssetMandateClient};
use sync_asset_vault::price::{Asset, PriceData, Round};
use sync_asset_vault::{AssetVault, AssetVaultClient};
use sync_common::Ticket;
use sync_tests::{FixtureOracle, FixturePool, FixturePoolClient, UNIT};

pub const NOW: u64 = 1_700_000_000;
pub const TESTNET: [u8; 32] = [
    0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd, 0x44,
    0xb3, 0x3f, 0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec, 0xd4, 0x72,
];
pub const RICH: i128 = 1_000_000 * UNIT;
pub const MEMBERS: [&str; 4] = ["alice", "bob", "carol", "dave"];

#[contract]
pub struct Reflector;

#[contractimpl]
impl Reflector {
    pub fn set(env: Env, symbol: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&symbol, &PriceData { price, timestamp });
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(s) => env.storage().instance().get(&s),
            Asset::Stellar(_) => None,
        }
    }
    pub fn decimals(_env: Env) -> u32 {
        14
    }
}

#[contract]
pub struct Chainlink;

#[contractimpl]
impl Chainlink {
    pub fn set(env: Env, feed: BytesN<32>, price: i128, timestamp: u64) {
        let round = Round {
            answer: I256::from_i128(&env, price),
            round_id: 1,
            timestamp,
        };
        env.storage().instance().set(&feed, &round);
    }
    pub fn latest_round(env: Env, data_id: BytesN<32>, _decimals: u32) -> Round {
        env.storage().instance().get(&data_id).unwrap()
    }
    pub fn decimals(_env: Env, _data_id: BytesN<32>) -> u32 {
        18
    }
}

pub fn wasm_hash(a: &Address) -> BytesN<32> {
    match a.executable() {
        Some(Executable::Wasm(h)) => h,
        other => panic!("not a contract: {other:?}"),
    }
}

pub fn bytes(env: &Env, text: &str) -> BytesN<32> {
    let mut b = [0u8; 32];
    b[..text.len()].copy_from_slice(text.as_bytes());
    BytesN::from_array(env, &b)
}

/// A refusal by name, or "token" / "trap" for a failure that is not one of the three contracts'.
pub fn name_of(code: u32) -> &'static str {
    const VAULT: [(u32, &str); 59] = [
        (801, "NotInitialized"),
        (802, "BadConfig"),
        (803, "BadAsset"),
        (804, "BadAmount"),
        (805, "DeadlinePassed"),
        (806, "OpUsed"),
        (807, "NoMandate"),
        (808, "Paused"),
        (809, "Expired"),
        (810, "HashMismatch"),
        (811, "NotMember"),
        (812, "TooManyHolders"),
        (813, "Unreconciled"),
        (814, "Insolvent"),
        (815, "UseSingleDeposit"),
        (816, "MinShares"),
        (817, "TransferMismatch"),
        (818, "PricedDisabled"),
        (819, "PricedCap"),
        (820, "Weight"),
        (821, "PriceMissing"),
        (822, "PriceStale"),
        (823, "PriceInvalid"),
        (824, "PriceDivergence"),
        (825, "PriceOutOfBounds"),
        (826, "OracleCodeMismatch"),
        (827, "InsufficientShares"),
        (828, "BadLeg"),
        (829, "MinOut"),
        (830, "NothingToPay"),
        (831, "InsufficientLiquidity"),
        (832, "NoRequest"),
        (833, "NotOwner"),
        (834, "NothingToUnwind"),
        (835, "DeadlineTooFar"),
        (836, "AgentRevoked"),
        (837, "UnknownPool"),
        (838, "PoolCodeMismatch"),
        (839, "TooManyPools"),
        (840, "MinEffect"),
        (841, "LiquidReserve"),
        (842, "Exposure"),
        (843, "ExpenseDenied"),
        (844, "ExpenseCap"),
        (847, "Overflow"),
        (848, "BadAction"),
        (849, "PricedNotAllowed"),
        (850, "PricedTooSmall"),
        (853, "IntentExists"),
        (854, "NoIntent"),
        (855, "IntentMismatch"),
        (856, "IntentUsed"),
        (857, "HolderUnapproved"),
        (858, "NotFormerHolder"),
        (859, "HolderApproved"),
        (860, "PayoutTooSoon"),
        (861, "HolderQueued"),
        (0, "token"),
        (1, "token"),
    ];
    const MANDATE: [&str; 14] = [
        "BadFounders",
        "NotMember",
        "BadVersion",
        "BadBinding",
        "BadParams",
        "NoProposal",
        "HashMismatch",
        "DeadlinePassed",
        "NotVoter",
        "AlreadyApproved",
        "MissingApproval",
        "NoActive",
        "Overflow",
        "HolderWait",
    ];
    match code {
        901..=914 => MANDATE[(code - 901) as usize],
        1002 => "Paused",
        1003 => "Expired",
        1004 => "AgentRevoked",
        1011 => "OverBudget",
        1017 => "DeadlinePassed",
        1018 => "NonceUsed",
        1019 => "ActionNotAllowed",
        1020 => "PoolNotAllowed",
        1021 => "BadAmount",
        1022 => "PeriodCap",
        1005 => "NotAgent",
        1007 => "NoLease",
        1008 => "LeaseDead",
        1012 => "NotAllowed",
        1015 => "StaleMandate",
        1016 => "NotHolder",
        1006 => "RootExists",
        1013 => "AlreadyClosed",
        1001..=1099 => "authority",
        _ => VAULT
            .iter()
            .find(|(c, _)| *c == code)
            .map_or("token", |(_, n)| n),
    }
}

pub fn outcome<T, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
) -> Result<T, &'static str> {
    match r {
        Ok(Ok(v)) => Ok(v),
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => {
            Err(name_of(e.get_code()))
        }
        Err(Err(InvokeError::Contract(c))) => Err(name_of(c)),
        _ => Err("trap"),
    }
}

/// What the members agree on, by name.
#[derive(Clone)]
pub struct Terms {
    pub members: std::vec::Vec<std::string::String>,
    pub expires_at: u64,
    pub agent_expires_at: u64,
    pub period_secs: u64,
    pub asset: [AssetTerms; 2],
    pub max_exposure_bps: u32,
    pub price: Option<PriceTerms>,
    /// `(pool name, asset, exposure)`, in place of the world's pools at `max_exposure_bps`.
    pub rules: Option<std::vec::Vec<(std::string::String, u32, u32)>>,
    pub payee: Option<std::string::String>,
}

pub fn asset_terms() -> AssetTerms {
    AssetTerms {
        max_action: RICH,
        max_period_spend: RICH,
        agent_budget: 10 * RICH,
        min_liquid_bps: 1_000,
        expense_max_op: 5 * UNIT,
        expense_max_period: 20 * UNIT,
    }
}

pub fn price_terms() -> PriceTerms {
    let all = Cap {
        bps: 1_000,
        amount: RICH,
    };
    PriceTerms {
        reflector_max_age: 600,
        xlm_max_age: 14_400,
        usdc_max_age: 90_000,
        max_divergence_bps: 200,
        haircut_bps: 200,
        min_rate: 1,
        max_rate: 1_000_000_000_000,
        priced_deposit: true,
        op: all.clone(),
        member: all.clone(),
        period: all,
        life_bps: 2_000,
        xlm_min_bps: 0,
        xlm_max_bps: 10_000,
    }
}

impl Terms {
    pub fn new(mode_: u32) -> Terms {
        Terms {
            members: MEMBERS.iter().map(|m| m.to_string()).collect(),
            expires_at: NOW + 365 * 86_400,
            agent_expires_at: NOW + 180 * 86_400,
            period_secs: 86_400,
            asset: [asset_terms(), asset_terms()],
            max_exposure_bps: 8_000,
            price: (mode_ == mode::MIXED).then(price_terms),
            rules: None,
            payee: Some("payee".to_string()),
        }
    }
}

pub struct World {
    pub env: Env,
    pub mode: u32,
    pub mandate: Address,
    pub authority: Address,
    pub vault: Address,
    pub usdc: Address,
    pub xlm: Address,
    pub reflector: Address,
    pub chainlink: Address,
    pub agent: Address,
    pub sink: Address,
    pub group_id: BytesN<32>,
    pub pools: BTreeMap<std::string::String, Address>,
    /// `(pool name, asset)` the mandate allows.
    pub rules: std::vec::Vec<(std::string::String, u32)>,
    who: RefCell<BTreeMap<std::string::String, Address>>,
    pub hashes: RefCell<BTreeMap<std::string::String, BytesN<32>>>,
    pub leases: RefCell<std::vec::Vec<u64>>,
    nonce: Cell<u64>,
}

/// `(env, usdc, xlm, count)` to the pools.
pub type DeployPools = fn(&Env, &Address, &Address, u32) -> std::vec::Vec<Address>;

/// A `G...` account: the only kind of address terms accept as their agent.
pub fn account(env: &Env, seed: u8) -> Address {
    use soroban_sdk::xdr::{AccountId, PublicKey, ScAddress, Uint256};
    let key = PublicKey::PublicKeyTypeEd25519(Uint256([seed; 32]));
    Address::try_from_val(env, &ScAddress::Account(AccountId(key))).unwrap()
}

pub struct Setup {
    pub mode: u32,
    pub allow_priced: bool,
    pub now: u64,
    pub min_first: [i128; 2],
    pub pools: std::vec::Vec<(std::string::String, u32)>,
    pub members: std::vec::Vec<std::string::String>,
    /// Vault, mandate and authority from the release build instead of the native code.
    pub wasm: bool,
    /// Pools deployed by the caller over these tokens, in place of the fixture pool: one address per
    /// distinct pool name, in the order the names first appear.
    pub deploy: Option<DeployPools>,
    /// An environment and its `(usdc, xlm)` tokens to build into, beside what is already there.
    pub host: Option<(Env, Address, Address)>,
}

impl Setup {
    pub fn new(mode_: u32) -> Setup {
        let p = |n: &str, a: u32| (n.to_string(), a);
        Setup {
            mode: mode_,
            allow_priced: mode_ == mode::MIXED,
            now: NOW,
            min_first: [UNIT, UNIT],
            members: MEMBERS.iter().map(|m| m.to_string()).collect(),
            wasm: false,
            deploy: None,
            host: None,
            pools: match mode_ {
                mode::MIXED => vec![p("pu", USDC), p("px", XLM)],
                m => vec![p("p", m)],
            },
        }
    }
}

impl World {
    pub fn new(setup: &Setup) -> World {
        let env = setup.host.as_ref().map_or_else(
            || {
                Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
                    capture_snapshot_at_drop: false,
                })
            },
            |h| h.0.clone(),
        );
        env.ledger().with_mut(|l| {
            l.timestamp = setup.now;
            l.sequence_number = 1_000;
            l.network_id = TESTNET;
            l.min_persistent_entry_ttl = 500_000;
            l.min_temp_entry_ttl = 1_000_000;
            l.max_entry_ttl = 3_000_000;
        });
        env.cost_estimate().budget().reset_unlimited();
        env.mock_all_auths();

        let token = || {
            let admin = Address::generate(&env);
            let sac = env.register_stellar_asset_contract_v2(admin);
            sac.issuer()
                .set_flag(soroban_sdk::testutils::IssuerFlags::RevocableFlag);
            sac.address()
        };
        let (usdc, xlm) = match &setup.host {
            Some((_, usdc, xlm)) => (usdc.clone(), xlm.clone()),
            None => (token(), token()),
        };
        let oracle = env.register(FixtureOracle, ());
        let mut pools = BTreeMap::new();
        if let Some(deploy) = setup.deploy {
            let mut names: std::vec::Vec<&str> = std::vec::Vec::new();
            for (name, _) in &setup.pools {
                if !names.contains(&name.as_str()) {
                    names.push(name);
                }
            }
            let deployed = deploy(&env, &usdc, &xlm, names.len() as u32);
            for (name, pool) in names.iter().zip(deployed) {
                pools.insert(name.to_string(), pool);
            }
        }
        for (name, _) in setup.pools.iter().filter(|_| setup.deploy.is_none()) {
            pools.entry(name.clone()).or_insert_with(|| {
                let pool = env.register(FixturePool, (oracle.clone(),));
                let c = FixturePoolClient::new(&env, &pool);
                for t in [&usdc, &xlm] {
                    c.add_reserve(t);
                    token::StellarAssetClient::new(&env, t).mint(&pool, &1_000_000_000_000_000_000);
                }
                pool
            });
        }
        let reflector = env.register(Reflector, ());
        let chainlink = env.register(Chainlink, ());
        let mandate = Address::generate(&env);
        let authority = Address::generate(&env);
        let vault = Address::generate(&env);
        let agent = account(&env, 0xa6);
        let sink = Address::generate(&env);
        let group_id = BytesN::from_array(&env, &[7; 32]);

        let mut oracles: Vec<OracleConfig> = Vec::new(&env);
        if setup.mode == mode::MIXED {
            oracles.push_back(OracleConfig {
                reflector: reflector.clone(),
                reflector_hash: wasm_hash(&reflector),
                chainlink: chainlink.clone(),
                chainlink_hash: wasm_hash(&chainlink),
                feed_xlm: bytes(&env, "XLM"),
                feed_usdc: bytes(&env, "USDC"),
            });
        }
        let min_first = Vec::from_array(&env, setup.min_first);
        let code = |name: &str| {
            let dir = concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../target/wasm32v1-none/release/"
            );
            std::fs::read(format!("{dir}sync_asset_{name}.wasm"))
                .expect("run `stellar contract build` first")
        };
        let vault_args = (VaultConfig {
            mode: setup.mode,
            mandate: mandate.clone(),
            authority: authority.clone(),
            usdc: usdc.clone(),
            xlm: xlm.clone(),
            min_first,
            allow_priced_deposit: setup.allow_priced,
            oracle: oracles,
        },);
        let authority_args = (mandate.clone(), vault.clone());
        if setup.wasm {
            env.register_at(&vault, code("vault").as_slice(), vault_args);
            env.register_at(&authority, code("authority").as_slice(), authority_args);
        } else {
            env.register_at(&vault, AssetVault, vault_args);
            env.register_at(&authority, AssetAuthority, authority_args);
        }

        let w = World {
            mode: setup.mode,
            mandate,
            authority,
            vault,
            usdc,
            xlm,
            reflector,
            chainlink,
            agent,
            sink,
            group_id,
            pools,
            rules: setup.pools.clone(),
            who: RefCell::new(BTreeMap::new()),
            hashes: RefCell::new(BTreeMap::new()),
            leases: RefCell::new(std::vec::Vec::new()),
            nonce: Cell::new(0),
            env,
        };
        let mut founders: std::vec::Vec<Address> =
            setup.members.iter().map(|m| w.addr(m)).collect();
        founders.sort();
        let founders = Vec::from_iter(&w.env, founders);
        let mandate_args = (
            w.group_id.clone(),
            w.vault.clone(),
            wasm_hash(&w.vault),
            w.authority.clone(),
            wasm_hash(&w.authority),
            w.mode,
            w.usdc.clone(),
            w.xlm.clone(),
            founders,
        );
        if setup.wasm {
            w.env
                .register_at(&w.mandate, code("mandate").as_slice(), mandate_args);
        } else {
            w.env.register_at(&w.mandate, AssetMandate, mandate_args);
        }
        for m in &setup.members {
            w.mint(USDC, &w.addr(m), RICH);
            w.mint(XLM, &w.addr(m), RICH);
        }
        w.feeds(2_500_000, 2_500_000, 60, 600);
        w
    }

    /// The same world with `terms` active as "mandate-1".
    pub fn active(setup: &Setup, terms: &Terms) -> World {
        let w = World::new(setup);
        w.adopt("mandate-1", terms);
        w
    }

    pub fn addr(&self, name: &str) -> Address {
        match name {
            "vault" => self.vault.clone(),
            "agent" => self.agent.clone(),
            _ => self
                .who
                .borrow_mut()
                .entry(name.to_string())
                .or_insert_with(|| Address::generate(&self.env))
                .clone(),
        }
    }

    pub fn name(&self, a: &Address) -> std::string::String {
        self.who
            .borrow()
            .iter()
            .find(|(_, x)| *x == a)
            .map_or_else(|| "?".to_string(), |(n, _)| n.clone())
    }

    pub fn token(&self, asset: u32) -> Address {
        if asset == USDC {
            self.usdc.clone()
        } else {
            self.xlm.clone()
        }
    }

    pub fn v(&self) -> AssetVaultClient<'_> {
        AssetVaultClient::new(&self.env, &self.vault)
    }
    pub fn m(&self) -> AssetMandateClient<'_> {
        AssetMandateClient::new(&self.env, &self.mandate)
    }
    pub fn a(&self) -> AssetAuthorityClient<'_> {
        AssetAuthorityClient::new(&self.env, &self.authority)
    }
    pub fn pool(&self, name: &str) -> FixturePoolClient<'_> {
        FixturePoolClient::new(&self.env, &self.pools[name])
    }

    pub fn balance(&self, asset: u32, who: &Address) -> i128 {
        token::Client::new(&self.env, &self.token(asset)).balance(who)
    }
    pub fn mint(&self, asset: u32, to: &Address, amount: i128) {
        token::StellarAssetClient::new(&self.env, &self.token(asset)).mint(to, &amount);
    }
    pub fn burn_from(&self, asset: u32, from: &Address, amount: i128) {
        token::Client::new(&self.env, &self.token(asset)).transfer(from, &self.sink, &amount);
    }
    pub fn block(&self, who: &Address) {
        for t in [&self.usdc, &self.xlm] {
            token::StellarAssetClient::new(&self.env, t).set_authorized(who, &false);
        }
    }

    pub fn unblock(&self, who: &Address) {
        for t in [&self.usdc, &self.xlm] {
            token::StellarAssetClient::new(&self.env, t).set_authorized(who, &true);
        }
    }

    pub fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    pub fn at(&self, now: u64) {
        self.env.ledger().with_mut(|l| l.timestamp = now);
    }
    /// Both sources fresh. Rates are USDC per XLM scaled by 1e7; USDC is 1 USD on both.
    pub fn feeds(&self, r: i128, c: i128, age_r: u64, age_c: u64) {
        let now = self.now();
        self.reflector_price("XLM", r * 10_i128.pow(7), now - age_r);
        self.reflector_price("USDC", 10_i128.pow(14), now - age_r);
        self.chainlink_price("XLM", c * 10_i128.pow(11), now - age_c);
        self.chainlink_price("USDC", 10_i128.pow(18), now - age_c);
    }
    pub fn reflector_price(&self, symbol: &str, price: i128, at: u64) {
        ReflectorClient::new(&self.env, &self.reflector).set(
            &Symbol::new(&self.env, symbol),
            &price,
            &at,
        );
    }
    pub fn chainlink_price(&self, feed: &str, price: i128, at: u64) {
        ChainlinkClient::new(&self.env, &self.chainlink).set(&bytes(&self.env, feed), &price, &at);
    }

    pub fn params(&self, t: &Terms, version: u32, approval_deadline: u64) -> Params {
        let env = &self.env;
        let mut members: std::vec::Vec<Address> = t.members.iter().map(|m| self.addr(m)).collect();
        members.sort();
        let named: std::vec::Vec<(std::string::String, u32, u32)> =
            t.rules.clone().unwrap_or_else(|| {
                self.rules
                    .iter()
                    .map(|(n, a)| (n.clone(), *a, t.max_exposure_bps))
                    .collect()
            });
        let mut rules: std::vec::Vec<(Address, u32, u32)> = named
            .iter()
            .map(|(n, a, bps)| (self.pools[n].clone(), *a, *bps))
            .collect();
        rules.sort();
        let mut pools = Vec::new(env);
        for (pool, asset, max_exposure_bps) in rules {
            pools.push_back(PoolRule {
                wasm_hash: wasm_hash(&pool),
                pool,
                asset,
                max_exposure_bps,
            });
        }
        let none = AssetTerms {
            max_action: 0,
            max_period_spend: 0,
            agent_budget: 0,
            min_liquid_bps: 0,
            expense_max_op: 0,
            expense_max_period: 0,
        };
        let of = |a: u32| {
            if mode::allows(self.mode, a) {
                t.asset[a as usize].clone()
            } else {
                none.clone()
            }
        };
        let mut price = Vec::new(env);
        if let Some(p) = &t.price {
            price.push_back(p.clone());
        }
        let mut payee = Vec::new(env);
        if let Some(p) = &t.payee {
            payee.push_back(self.addr(p));
        }
        Params {
            schema: 1,
            version,
            group_id: self.group_id.clone(),
            network_id: env.ledger().network_id(),
            vault: self.vault.clone(),
            authority: self.authority.clone(),
            mode: self.mode,
            usdc: self.usdc.clone(),
            xlm: self.xlm.clone(),
            members: Vec::from_iter(env, members),
            assets: Vec::from_array(env, [of(USDC), of(XLM)]),
            pools,
            price,
            expense_payee: payee,
            period_secs: t.period_secs,
            agent: self.agent.clone(),
            agent_expires_at: t.agent_expires_at,
            approval_deadline,
            expires_at: t.expires_at,
            terms_hash: BytesN::from_array(env, &[9; 32]),
        }
    }

    pub fn next_version(&self) -> u32 {
        self.env.as_contract(&self.mandate, || {
            let key = soroban_sdk::vec![&self.env, Symbol::new(&self.env, "LastVersion")];
            self.env.storage().persistent().get(&key).unwrap_or(0_u32)
        }) + 1
    }

    pub fn propose(
        &self,
        by: &str,
        name: &str,
        t: &Terms,
        approval_deadline: u64,
    ) -> Result<(), &'static str> {
        let p = self.params(t, self.next_version(), approval_deadline);
        let hash = outcome(self.m().try_propose(&self.addr(by), &p))?;
        self.hashes.borrow_mut().insert(name.to_string(), hash);
        Ok(())
    }

    pub fn hash(&self, name: &str) -> BytesN<32> {
        self.hashes
            .borrow()
            .get(name)
            .cloned()
            .unwrap_or_else(|| BytesN::from_array(&self.env, &[0; 32]))
    }

    /// Proposed, approved by every listed member and activated.
    pub fn adopt(&self, name: &str, t: &Terms) {
        self.propose(&t.members[0], name, t, self.now() + 30 * 86_400)
            .unwrap();
        for m in &t.members {
            self.m().approve(&self.addr(m), &self.hash(name));
        }
        self.m().activate(&self.hash(name));
    }

    pub fn key(&self) -> BytesN<32> {
        self.nonce.set(self.nonce.get() + 1);
        let mut b = [0xaa; 32];
        b[..8].copy_from_slice(&self.nonce.get().to_be_bytes());
        BytesN::from_array(&self.env, &b)
    }

    /// The root lease of the active epoch, opened on first use; 0 when none can be opened.
    pub fn lease(&self, asset: u32) -> u64 {
        let Some(a) = self.m().active() else {
            return 0;
        };
        if let Some(id) = self.a().root(&a.epoch, &asset) {
            return id;
        }
        match outcome(self.a().try_open_root(&self.agent, &asset)) {
            Ok(id) => {
                self.leases.borrow_mut().push(id);
                id
            }
            Err(_) => 0,
        }
    }

    pub fn ticket(&self, act: u32, target: &Address, asset: u32, amount: i128) -> Ticket {
        let a = self.m().active().unwrap();
        Ticket {
            agent: self.agent.clone(),
            lease: self.lease(asset),
            action: act,
            pool: target.clone(),
            asset: self.token(asset),
            amount,
            min_effect: if act == action::WITHDRAW { amount } else { 0 },
            nonce: self.key(),
            deadline: self.now() + 100,
            mandate_hash: a.hash,
            epoch: a.epoch,
            snapshot_hash: BytesN::from_array(&self.env, &[1; 32]),
            plan_hash: BytesN::from_array(&self.env, &[2; 32]),
        }
    }

    pub fn exec(&self, t: &Ticket) -> Result<i128, &'static str> {
        outcome(self.v().try_execute(t))
    }

    pub fn supply(&self, pool: &str, asset: u32, amount: i128) -> Result<i128, &'static str> {
        let t = self.ticket(action::SUPPLY, &self.pools[pool], asset, amount);
        self.exec(&t)
    }

    pub fn pool_b_rate(&self, pool: &Address, asset: u32) -> i128 {
        FixturePoolClient::new(&self.env, pool)
            .get_reserve(&self.token(asset))
            .data
            .b_rate
    }

    /// The vault's b tokens in one reserve. Reads positions only.
    pub fn b_tokens(&self, pool: &str, asset: u32) -> i128 {
        self.pool(pool)
            .get_positions(&self.vault)
            .supply
            .get(asset)
            .unwrap_or(0)
    }

    /// A pool that traps when asked about one reserve.
    pub fn break_reserve(&self, pool: &str, asset: u32) {
        self.env.as_contract(&self.pools[pool], || {
            let key = (Symbol::new(&self.env, "Reserve"), self.token(asset));
            assert!(self.env.storage().persistent().has(&key));
            self.env.storage().persistent().remove(&key);
        });
    }

    /// Deposit by the member themselves with no share minimum, under "mandate-1".
    pub fn deposit(&self, who: &str, asset: u32, amount: i128) -> Result<i128, &'static str> {
        let m = self.addr(who);
        outcome(self.v().try_deposit(
            &m,
            &m,
            &asset,
            &amount,
            &0,
            &self.hash("mandate-1"),
            &(self.now() + 1_000),
            &self.key(),
            &true,
        ))
    }

    pub fn ratio(&self, who: &str, usdc: i128, xlm: i128) -> Result<i128, &'static str> {
        let m = self.addr(who);
        outcome(self.v().try_deposit_ratio(
            &m,
            &m,
            &usdc,
            &xlm,
            &0,
            &self.hash("mandate-1"),
            &(self.now() + 1_000),
            &self.key(),
        ))
        .map(|r| r.0)
    }

    pub fn exit(&self, who: &str, shares: i128) -> Result<(i128, i128), &'static str> {
        let forfeit = Vec::new(&self.env);
        outcome(self.v().try_redeem_in_kind(
            &self.addr(who),
            &shares,
            &0,
            &0,
            &forfeit,
            &self.key(),
        ))
    }
}

pub fn set_rate(w: &World, pool: &Address, asset: u32, b_rate: i128) {
    let c = FixturePoolClient::new(&w.env, pool);
    let d_rate = c.get_reserve(&w.token(asset)).data.d_rate;
    c.set_rates(&w.token(asset), &b_rate, &d_rate);
}

pub fn token_send(w: &World, asset: u32, from: &Address, to: &Address, amount: i128) {
    token::Client::new(&w.env, &w.token(asset)).transfer(from, to, &amount);
}
