//! Test harness. `FixturePool` and `FixtureOracle` are hand-written doubles for accounting and
//! authorization unit tests only. They are NOT Blend and produce no upstream or live evidence.

pub mod fixture;
pub mod venue_fixture;

use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, InvokeError, Val, Vec,
};
use sync_authority::{Authority, AuthorityClient};
use sync_common::{
    action, Debt, DebtRule, Intent, MandateParams, NavQuote, PoolRule, Ticket, Valuation,
};
use sync_group_vault::{GroupVault, GroupVaultClient};
pub use sync_group_vault::{EXIT_BUFFER_BPS, MAX_REDEEM_SECS, MIN_MINT};

/// What an unwind holds for a claim: the claim and its exit buffer.
pub fn buffered(claim: i128) -> i128 {
    claim + (claim * EXIT_BUFFER_BPS + 9_999) / 10_000
}
use sync_mandate::{Mandate, MandateClient};

pub use fixture::{FixtureOracle, FixtureOracleClient, FixturePool, FixturePoolClient};

pub const UNIT: i128 = 10_000_000;
pub const NOW: u64 = 1_000_000;
pub const MIN_FIRST: i128 = UNIT;
pub const QUOTE_AGE: u32 = 5;

/// Contract error code of a `try_` call, panicking on success or a non-contract failure.
pub fn code<T: core::fmt::Debug, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
) -> u32 {
    match r {
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => e.get_code(),
        Err(Err(InvokeError::Contract(c))) => c,
        other => panic!("expected a contract error, got {other:?}"),
    }
}

/// Asserts the call failed in the host for lack of authorization (not with a contract error).
pub fn assert_auth_failure<T: core::fmt::Debug, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
) {
    match r {
        Err(Ok(e)) if !e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => {}
        Err(Err(InvokeError::Abort)) => {}
        other => panic!("expected an authorization failure, got {other:?}"),
    }
}

#[derive(Clone)]
pub struct Opts {
    pub members: u32,
    pub debt_asset_is_base: Option<bool>,
    pub min_liquid_bps: u32,
    pub max_exposure_bps: u32,
    pub max_action: i128,
    pub max_period_spend: i128,
    pub agent_budget: i128,
    pub activate: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Opts {
            members: 3,
            debt_asset_is_base: None,
            min_liquid_bps: 1_000,
            max_exposure_bps: 9_000,
            max_action: 1_000 * UNIT,
            max_period_spend: 10_000 * UNIT,
            agent_budget: 100_000 * UNIT,
            activate: true,
        }
    }
}

pub struct H {
    pub env: Env,
    pub mandate: Address,
    pub authority: Address,
    pub vault: Address,
    pub asset: Address,
    pub other_asset: Address,
    pub pool: Address,
    pub pool2: Address,
    pub oracle: Address,
    pub members: std::vec::Vec<Address>,
    pub agent: Address,
    pub outsider: Address,
    pub group_id: BytesN<32>,
    pub opts: Opts,
    nonce: std::cell::Cell<u64>,
}

impl Default for H {
    fn default() -> H {
        H::new()
    }
}

impl H {
    pub fn new() -> H {
        H::with(Opts::default())
    }

    pub fn with(opts: Opts) -> H {
        let env = Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().with_mut(|l| {
            l.timestamp = NOW;
            l.sequence_number = 1_000;
            l.min_persistent_entry_ttl = 500_000;
            l.min_temp_entry_ttl = 1_000_000;
            l.max_entry_ttl = 3_000_000;
        });
        env.cost_estimate().budget().reset_unlimited();

        let admin = Address::generate(&env);
        let asset = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let other_asset = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let oracle = env.register(FixtureOracle, ());
        let pool = env.register(FixturePool, (oracle.clone(),));
        let pool2 = env.register(FixturePool, (oracle.clone(),));
        for p in [&pool, &pool2] {
            let c = FixturePoolClient::new(&env, p);
            c.add_reserve(&asset);
            c.add_reserve(&other_asset);
        }
        let o = FixtureOracleClient::new(&env, &oracle);
        o.set_price(&asset, &UNIT, &NOW);
        o.set_price(&other_asset, &UNIT, &NOW);

        let mandate = Address::generate(&env);
        let authority = Address::generate(&env);
        let vault = Address::generate(&env);
        let mut members: std::vec::Vec<Address> =
            (0..opts.members).map(|_| Address::generate(&env)).collect();
        members.sort();
        let agent = Address::generate(&env);
        let outsider = Address::generate(&env);
        let group_id = BytesN::from_array(&env, &[7; 32]);

        let mut founders = Vec::new(&env);
        for m in &members {
            founders.push_back(m.clone());
        }
        env.register_at(
            &mandate,
            Mandate,
            (
                group_id.clone(),
                vault.clone(),
                authority.clone(),
                asset.clone(),
                founders,
            ),
        );
        env.register_at(&authority, Authority, (mandate.clone(), vault.clone()));
        env.register_at(
            &vault,
            GroupVault,
            (
                mandate.clone(),
                authority.clone(),
                asset.clone(),
                QUOTE_AGE,
                MIN_FIRST,
            ),
        );

        // Funding setup: the asset admin mints. These mocks are replaced before any call under test.
        env.mock_all_auths();
        for m in &members {
            StellarAssetClient::new(&env, &asset).mint(m, &(1_000_000 * UNIT));
        }
        StellarAssetClient::new(&env, &asset).mint(&outsider, &(1_000_000 * UNIT));
        StellarAssetClient::new(&env, &asset).mint(&agent, &(1_000 * UNIT));
        for p in [&pool, &pool2] {
            StellarAssetClient::new(&env, &other_asset).mint(p, &(1_000_000 * UNIT));
        }
        env.set_auths(&[]);

        let h = H {
            env,
            mandate,
            authority,
            vault,
            asset,
            other_asset,
            pool,
            pool2,
            oracle,
            members,
            agent,
            outsider,
            group_id,
            opts,
            nonce: std::cell::Cell::new(0),
        };
        if h.opts.activate {
            h.activate(&h.params(1));
        }
        h
    }

    // ---- clients ----
    pub fn m(&self) -> MandateClient<'_> {
        MandateClient::new(&self.env, &self.mandate)
    }
    pub fn a(&self) -> AuthorityClient<'_> {
        AuthorityClient::new(&self.env, &self.authority)
    }
    pub fn v(&self) -> GroupVaultClient<'_> {
        GroupVaultClient::new(&self.env, &self.vault)
    }
    pub fn p(&self) -> FixturePoolClient<'_> {
        FixturePoolClient::new(&self.env, &self.pool)
    }
    pub fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.asset)
    }
    pub fn balance(&self, a: &Address) -> i128 {
        self.token().balance(a)
    }

    // ---- authorization: exactly one signer, exactly one invocation tree ----
    pub fn auth_tree(
        &self,
        who: &Address,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        subs: &[MockAuthInvoke],
    ) {
        self.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract,
                fn_name: f,
                args,
                sub_invokes: subs,
            },
        }]);
    }
    pub fn auth(&self, who: &Address, contract: &Address, f: &str, args: Vec<Val>) {
        self.auth_tree(who, contract, f, args, &[]);
    }
    /// Authorization for `contract.f(args)` including the nested token transfer from `who`.
    pub fn auth_paying(
        &self,
        who: &Address,
        contract: &Address,
        f: &str,
        args: Vec<Val>,
        to: &Address,
        amount: i128,
    ) {
        let sub = MockAuthInvoke {
            contract: &self.asset,
            fn_name: "transfer",
            args: (who.clone(), to.clone(), amount).into_val(&self.env),
            sub_invokes: &[],
        };
        self.auth_tree(who, contract, f, args, &[sub]);
    }
    pub fn no_auth(&self) {
        self.env.set_auths(&[]);
    }

    // ---- mandate ----
    pub fn params(&self, version: u32) -> MandateParams {
        let env = &self.env;
        let mut members = Vec::new(env);
        for m in &self.members {
            members.push_back(m.clone());
        }
        let mut rules: std::vec::Vec<Address> = vec![env, self.pool.clone(), self.pool2.clone()]
            .iter()
            .collect();
        rules.sort();
        let mut pools = Vec::new(env);
        for p in rules {
            pools.push_back(PoolRule {
                wasm_hash: self.wasm_hash(&p),
                pool: p,
                max_exposure_bps: self.opts.max_exposure_bps,
            });
        }
        let debt = Debt(self.opts.debt_asset_is_base.map(|base| DebtRule {
            asset: if base {
                self.asset.clone()
            } else {
                self.other_asset.clone()
            },
            max_debt: 500 * UNIT,
            min_health_bps: 15_000,
        }));
        let now = env.ledger().timestamp();
        MandateParams {
            version,
            group_id: self.group_id.clone(),
            network_id: env.ledger().network_id(),
            vault: self.vault.clone(),
            authority: self.authority.clone(),
            asset: self.asset.clone(),
            members,
            pools,
            debt,
            min_liquid_bps: self.opts.min_liquid_bps,
            max_action: self.opts.max_action,
            max_period_spend: self.opts.max_period_spend,
            period_secs: 86_400,
            agent_budget: self.opts.agent_budget,
            agent: self.agent.clone(),
            agent_expires_at: now + 500_000,
            oracle_max_age: 3_600,
            oracle_max_dev_bps: 500,
            approval_deadline: now + 10_000,
            expires_at: now + 1_000_000,
            terms_hash: BytesN::from_array(env, &[9; 32]),
        }
    }

    pub fn wasm_hash(&self, pool: &Address) -> BytesN<32> {
        match pool.executable() {
            Some(soroban_sdk::Executable::Wasm(h)) => h,
            other => panic!("unexpected executable {other:?}"),
        }
    }

    pub fn propose(&self, proposer: &Address, p: &MandateParams) -> BytesN<32> {
        self.auth(
            proposer,
            &self.mandate,
            "propose",
            (proposer.clone(), p.clone()).into_val(&self.env),
        );
        self.m().propose(proposer, p)
    }
    pub fn approve(&self, who: &Address, hash: &BytesN<32>) {
        self.auth(
            who,
            &self.mandate,
            "approve",
            (who.clone(), hash.clone()).into_val(&self.env),
        );
        self.m().approve(who, hash);
    }
    /// Propose by the first member, approve by every member of the proposal, activate.
    pub fn activate(&self, p: &MandateParams) -> BytesN<32> {
        let hash = self.propose(&self.members[0], p);
        for m in p.members.iter() {
            self.approve(&m, &hash);
        }
        self.no_auth();
        self.m().activate(&hash);
        hash
    }
    pub fn hash(&self) -> BytesN<32> {
        self.m().active().unwrap().hash
    }
    pub fn pause(&self, who: &Address) {
        self.auth(
            who,
            &self.mandate,
            "pause",
            (who.clone(),).into_val(&self.env),
        );
        self.m().pause(who);
    }
    pub fn revoke(&self, who: &Address) {
        self.auth(
            who,
            &self.mandate,
            "revoke_agent",
            (who.clone(),).into_val(&self.env),
        );
        self.m().revoke_agent(who);
    }

    // ---- vault: member actions ----
    pub fn key(&self) -> BytesN<32> {
        let n = self.nonce.get() + 1;
        self.nonce.set(n);
        let mut b = [0u8; 32];
        b[..8].copy_from_slice(&n.to_le_bytes());
        BytesN::from_array(&self.env, &b)
    }
    pub fn quote(&self) -> NavQuote {
        let v = self.v().valuation();
        NavQuote {
            ledger: v.ledger,
            total_shares: v.total_shares,
            liabilities: v.debt,
        }
    }
    #[allow(clippy::too_many_arguments)]
    pub fn try_deposit(
        &self,
        member: &Address,
        amount: i128,
        min_shares: i128,
        key: &BytesN<32>,
        hash: &BytesN<32>,
        quote: &NavQuote,
    ) -> Result<Result<i128, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>> {
        let deadline = self.env.ledger().timestamp() + 100;
        self.auth_paying(
            member,
            &self.vault,
            "deposit",
            (
                member.clone(),
                amount,
                min_shares,
                key.clone(),
                hash.clone(),
                deadline,
                quote.clone(),
            )
                .into_val(&self.env),
            &self.vault,
            amount,
        );
        self.v()
            .try_deposit(member, &amount, &min_shares, key, hash, &deadline, quote)
    }
    pub fn deposit(&self, member: &Address, amount: i128) -> i128 {
        let q = self.quote();
        self.try_deposit(member, amount, 0, &self.key(), &self.hash(), &q)
            .unwrap()
            .unwrap()
    }
    pub fn try_request(
        &self,
        member: &Address,
        shares: i128,
        min_out: i128,
    ) -> Result<Result<u64, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>> {
        let deadline = self.env.ledger().timestamp() + 1_000;
        self.auth(
            member,
            &self.vault,
            "request_redeem",
            (member.clone(), shares, min_out, deadline).into_val(&self.env),
        );
        self.v()
            .try_request_redeem(member, &shares, &min_out, &deadline)
    }
    pub fn request(&self, member: &Address, shares: i128) -> u64 {
        self.try_request(member, shares, 0).unwrap().unwrap()
    }
    pub fn cancel(&self, member: &Address, id: u64) {
        self.auth(
            member,
            &self.vault,
            "cancel_redeem",
            (member.clone(), id).into_val(&self.env),
        );
        self.v().cancel_redeem(member, &id);
    }
    pub fn redeem(&self, id: u64) -> i128 {
        self.no_auth();
        self.v().execute_redeem(&id)
    }
    pub fn try_unwind(
        &self,
        member: &Address,
        id: u64,
        pool: &Address,
    ) -> Result<Result<i128, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>> {
        self.auth(
            member,
            &self.vault,
            "unwind_for_exit",
            (member.clone(), id, pool.clone()).into_val(&self.env),
        );
        self.v().try_unwind_for_exit(member, &id, pool)
    }
    pub fn intent(&self, member: &Address, receiver: &Address, max: i128) -> Intent {
        Intent {
            id: self.key(),
            member: member.clone(),
            receiver: receiver.clone(),
            max_amount: max,
            min_shares: MIN_MINT,
            mandate_hash: self.hash(),
            expires_at: self.env.ledger().timestamp() + 5_000,
        }
    }
    pub fn register(&self, i: &Intent) {
        self.auth(
            &i.member,
            &self.vault,
            "register_intent",
            (i.clone(),).into_val(&self.env),
        );
        self.v().register_intent(i);
    }

    pub fn cancel_intent(&self, member: &Address, id: &BytesN<32>) {
        self.auth(
            member,
            &self.vault,
            "cancel_intent",
            (member.clone(), id.clone()).into_val(&self.env),
        );
        self.v().cancel_intent(member, id);
    }
    /// `repay_debt` signed by `member`, including the nested pull when paid from the wallet.
    pub fn try_repay(
        &self,
        member: &Address,
        pool: &Address,
        asset: &Address,
        amount: i128,
        from_wallet: bool,
    ) -> Result<Result<i128, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>> {
        let sub = MockAuthInvoke {
            contract: asset,
            fn_name: "transfer",
            args: (member.clone(), self.vault.clone(), amount).into_val(&self.env),
            sub_invokes: &[],
        };
        let subs = if from_wallet {
            std::vec![sub]
        } else {
            std::vec![]
        };
        self.auth_tree(
            member,
            &self.vault,
            "repay_debt",
            (
                member.clone(),
                pool.clone(),
                asset.clone(),
                amount,
                from_wallet,
            )
                .into_val(&self.env),
            &subs,
        );
        self.v()
            .try_repay_debt(member, pool, asset, &amount, &from_wallet)
    }

    // ---- authority and agent ----
    pub fn open_root(&self) -> u64 {
        self.auth(
            &self.agent,
            &self.authority,
            "open_root",
            (self.agent.clone(),).into_val(&self.env),
        );
        self.a().open_root(&self.agent)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn try_child(
        &self,
        signer: &Address,
        parent: u64,
        holder: &Address,
        actions: u32,
        pools: &Vec<Address>,
        max_action: i128,
        budget: i128,
        expires_at: u64,
    ) -> Result<Result<u64, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>> {
        self.auth(
            signer,
            &self.authority,
            "open_child",
            (
                parent,
                holder.clone(),
                actions,
                pools.clone(),
                max_action,
                budget,
                expires_at,
            )
                .into_val(&self.env),
        );
        self.a().try_open_child(
            &parent,
            holder,
            &actions,
            pools,
            &max_action,
            &budget,
            &expires_at,
        )
    }
    pub fn close(&self, caller: &Address, id: u64) {
        self.auth(
            caller,
            &self.authority,
            "close",
            (caller.clone(), id).into_val(&self.env),
        );
        self.a().close(caller, &id);
    }

    pub fn revoke_lease(&self, caller: &Address, id: u64) {
        self.auth(
            caller,
            &self.authority,
            "revoke",
            (caller.clone(), id).into_val(&self.env),
        );
        self.a().revoke(caller, &id);
    }

    pub fn ticket(&self, lease: u64, act: u32, amount: i128) -> Ticket {
        let a = self.m().active().unwrap();
        let asset = if act == action::BORROW || act == action::REPAY {
            a.params
                .debt
                .0
                .map(|d| d.asset)
                .unwrap_or_else(|| self.asset.clone())
        } else {
            self.asset.clone()
        };
        Ticket {
            agent: self.agent.clone(),
            lease,
            action: act,
            pool: self.pool.clone(),
            asset,
            amount,
            min_effect: 0,
            nonce: self.key(),
            deadline: self.env.ledger().timestamp() + 100,
            mandate_hash: a.hash,
            epoch: a.epoch,
            snapshot_hash: BytesN::from_array(&self.env, &[1; 32]),
            plan_hash: BytesN::from_array(&self.env, &[2; 32]),
        }
    }
    /// The agent signs `execute(ticket)` and nothing else.
    pub fn try_exec(
        &self,
        t: &Ticket,
    ) -> Result<Result<i128, soroban_sdk::Error>, Result<soroban_sdk::Error, InvokeError>> {
        self.auth(
            &t.agent,
            &self.vault,
            "execute",
            (t.clone(),).into_val(&self.env),
        );
        self.v().try_execute(t)
    }
    pub fn exec(&self, t: &Ticket) -> i128 {
        self.try_exec(t).unwrap().unwrap()
    }

    // ---- world ----
    pub fn advance(&self, secs: u64) {
        self.env.ledger().with_mut(|l| {
            l.timestamp += secs;
            l.sequence_number += (secs / 5) as u32 + 1;
        });
    }
    /// Moves the pool's supply rate by `bps` (gain or loss). Gains are backed by newly minted asset.
    pub fn move_rate(&self, pool: &Address, bps: i128) {
        let c = FixturePoolClient::new(&self.env, pool);
        let r = c.get_reserve(&self.asset);
        let new = r.data.b_rate + r.data.b_rate * bps / 10_000;
        c.set_rates(&self.asset, &new, &r.data.d_rate);
        if bps > 0 {
            let extra = r.data.b_supply * (new - r.data.b_rate) / 1_000_000_000_000 + 2;
            self.env.mock_all_auths();
            StellarAssetClient::new(&self.env, &self.asset).mint(pool, &extra);
            self.env.set_auths(&[]);
        }
    }
    pub fn donate(&self, from: &Address, to: &Address, amount: i128) {
        self.auth(
            from,
            &self.asset,
            "transfer",
            (from.clone(), to.clone(), amount).into_val(&self.env),
        );
        self.token().transfer(from, to, &amount);
    }
    pub fn val(&self) -> Valuation {
        self.v().valuation()
    }
}
