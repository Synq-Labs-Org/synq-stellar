//! TEST ONLY. A stand-in vault owner for the DeFindex venue proofs, not the Sync group vault: it has no
//! members, shares, mandate or agent. Its one admin makes it call `enter` and `exit`, authorizing exactly
//! the nested transfer docs/architecture/VENUES.md describes, and can take the tokens back.
#![no_std]

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractimpl, symbol_short,
    token::TokenClient,
    vec, Address, Env, IntoVal, Symbol,
};
use sync_common::VenueClient;

#[contract]
pub struct TestVaultOwner;

fn admin(env: &Env) {
    let a: Address = env
        .storage()
        .instance()
        .get(&symbol_short!("admin"))
        .unwrap();
    a.require_auth();
}

fn allow_transfer(env: &Env, token: &Address, to: &Address, amount: i128) {
    env.authorize_as_current_contract(vec![
        env,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: (env.current_contract_address(), to.clone(), amount).into_val(env),
            },
            sub_invocations: vec![env],
        }),
    ]);
}

#[contractimpl]
impl TestVaultOwner {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("admin"), &admin);
    }

    pub fn enter(env: Env, venue: Address, amount: i128) -> i128 {
        admin(&env);
        let v = VenueClient::new(&env, &venue);
        allow_transfer(&env, &v.base(), &venue, amount);
        v.enter(&amount)
    }

    pub fn exit(env: Env, venue: Address, receipt_amount: i128) -> i128 {
        admin(&env);
        let v = VenueClient::new(&env, &venue);
        allow_transfer(&env, &v.receipt(), &venue, receipt_amount);
        v.exit(&receipt_amount)
    }

    pub fn sweep(env: Env, token: Address, to: Address, amount: i128) {
        admin(&env);
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }
}
