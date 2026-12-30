//! Activation checks the links between mandate, vault and authority in both directions, and the code of
//! the other two. Nothing can change them afterwards.

use asset_common::*;
use soroban_sdk::{testutils::Address as _, Address, BytesN, Vec};
use sync_asset_authority::AssetAuthority;
use sync_asset_vault::AssetVault;
use sync_tests::UNIT;

use crate::asset_exits::group;
use crate::asset_world::*;

struct VaultArgs {
    mode: u32,
    mandate: Address,
    authority: Address,
    usdc: Address,
    xlm: Address,
}

fn honest(w: &World) -> VaultArgs {
    VaultArgs {
        mode: w.mode,
        mandate: w.mandate.clone(),
        authority: w.authority.clone(),
        usdc: w.usdc.clone(),
        xlm: w.xlm.clone(),
    }
}

fn another_token(w: &World) -> Address {
    w.env
        .register_stellar_asset_contract_v2(Address::generate(&w.env))
        .address()
}

/// The same code at the vault's address, configured with `a`.
fn rebuild(w: &World, a: VaultArgs) {
    let oracle: Vec<OracleConfig> = Vec::new(&w.env);
    w.env.register_at(
        &w.vault,
        AssetVault,
        (VaultConfig {
            mode: a.mode,
            mandate: a.mandate,
            authority: a.authority,
            usdc: a.usdc,
            xlm: a.xlm,
            min_first: Vec::from_array(&w.env, [UNIT, UNIT]),
            allow_priced_deposit: false,
            oracle,
        },),
    );
}

fn approved() -> World {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let t = Terms::new(mode::USDC_ONLY);
    w.propose("alice", "mandate-1", &t, w.now() + 100).unwrap();
    for m in MEMBERS {
        w.m().approve(&w.addr(m), &w.hash("mandate-1"));
    }
    w
}

fn activate(w: &World) -> Result<(), &'static str> {
    outcome(w.m().try_activate(&w.hash("mandate-1")))
}

#[test]
fn a_vault_or_authority_configured_for_anything_else_never_activates() {
    // The control: rebuilding with the honest values activates.
    let w = approved();
    rebuild(&w, honest(&w));
    assert_eq!(activate(&w), Ok(()));

    let edits: [fn(&World, &mut VaultArgs); 5] = [
        |w, a| a.mandate = Address::generate(&w.env),
        |w, a| a.authority = Address::generate(&w.env),
        |_, a| a.mode = mode::XLM_ONLY,
        |w, a| a.usdc = another_token(w),
        |w, a| a.xlm = another_token(w),
    ];
    for edit in edits {
        let w = approved();
        let mut args = honest(&w);
        edit(&w, &mut args);
        rebuild(&w, args);
        assert_eq!(activate(&w), Err("BadBinding"));
    }
    for swap_mandate in [true, false] {
        let w = approved();
        let other = Address::generate(&w.env);
        let pair = if swap_mandate {
            (other, w.vault.clone())
        } else {
            (w.mandate.clone(), other)
        };
        w.env.register_at(&w.authority, AssetAuthority, pair);
        assert_eq!(activate(&w), Err("BadBinding"));
    }
}

#[test]
fn terms_naming_another_group_vault_authority_or_token_are_never_proposed() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let base = w.params(&Terms::new(mode::USDC_ONLY), 1, w.now() + 100);
    let other = Address::generate(&w.env);
    let edits: [fn(&mut Params, &Address); 6] = [
        |p, o| p.vault = o.clone(),
        |p, o| p.authority = o.clone(),
        |p, o| p.usdc = o.clone(),
        |p, o| p.xlm = o.clone(),
        |p, _| p.mode = mode::XLM_ONLY,
        |p, _| p.group_id = BytesN::from_array(p.group_id.env(), &[8; 32]),
    ];
    for edit in edits {
        let mut p = base.clone();
        edit(&mut p, &other);
        assert_eq!(
            outcome(w.m().try_propose(&w.addr("alice"), &p)),
            Err("BadBinding")
        );
    }
}

#[test]
fn a_vault_without_active_terms_takes_no_money_and_no_ticket() {
    let w = approved();
    assert_eq!(w.deposit("alice", USDC, UNIT), Err("NoMandate"));
    assert!(w.a().try_open_root(&w.agent, &USDC).is_err());
}

#[test]
fn an_old_ticket_dies_with_new_terms() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    let old = w.ticket(action::SUPPLY, &w.pools["p"], USDC, UNIT);
    w.adopt("mandate-2", &Terms::new(mode::USDC_ONLY));
    assert!(w.exec(&old).is_err());
    assert_eq!(w.b_tokens("p", USDC), 0);
}
