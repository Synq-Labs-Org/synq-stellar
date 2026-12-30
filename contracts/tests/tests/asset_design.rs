//! Rules of `docs/ASSET_VAULT.md` that no shared vector reaches: the model checks no code hash, contract
//! link or position limit, publishes no event and has no lease of its own to close.

use asset_common::*;
use soroban_sdk::testutils::{Address as _, Events as _};
use soroban_sdk::xdr::{ContractEventBody, ScVal};
use soroban_sdk::{vec, Address, Vec};
use sync_asset_vault::{AssetVault, Leg};
use sync_common::Intent;
use sync_tests::UNIT;

use crate::asset_exits::group;
use crate::asset_world::*;

fn three_pools() -> Setup {
    let mut s = Setup::new(mode::USDC_ONLY);
    s.pools = ["a", "b", "c"].map(|p| (p.to_string(), USDC)).into();
    s
}

fn lending_to(pools: [&str; 2]) -> Terms {
    let mut t = Terms::new(mode::USDC_ONLY);
    t.rules = Some(pools.map(|p| (p.to_string(), USDC, 8_000)).into());
    t
}

/// Terms name at most two pools of an asset, but a position outlives its rule.
#[test]
fn a_third_open_position_of_an_asset_is_refused() {
    let w = World::active(&three_pools(), &lending_to(["a", "b"]));
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.supply("a", USDC, 10 * UNIT).unwrap();
    w.supply("b", USDC, 10 * UNIT).unwrap();
    w.adopt("mandate-2", &lending_to(["b", "c"]));
    assert_eq!(w.supply("c", USDC, 10 * UNIT), Err("TooManyPools"));
    // An open position can still be added to, and leaving one frees its place.
    w.supply("b", USDC, UNIT).unwrap();
    let forfeit = Vec::new(&w.env);
    let shares = w.v().shares(&w.addr("alice"));
    w.v()
        .redeem_in_kind(&w.addr("alice"), &shares, &0, &0, &forfeit, &w.key());
    w.deposit("bob", USDC, 100 * UNIT).unwrap_err();
    assert_eq!(w.v().pools().len(), 0);
}

#[test]
fn the_vault_is_not_built_from_a_bad_config() {
    let w = group(mode::USDC_ONLY);
    let good = w.v().config();
    let edits: [fn(&mut VaultConfig); 6] = [
        |c| c.mode = 3,
        |c| c.min_first.set(1, 9_999),
        |c| c.min_first = vec![c.min_first.env(), UNIT],
        |c| c.allow_priced_deposit = true,
        |c| c.xlm = c.usdc.clone(),
        |c| c.mode = mode::MIXED,
    ];
    for edit in edits {
        let mut c = good.clone();
        edit(&mut c);
        let at = Address::generate(&w.env);
        let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            w.env.register_at(&at, AssetVault, (c,));
        }));
        assert!(built.is_err());
    }
    w.env
        .register_at(&Address::generate(&w.env), AssetVault, (good,));
}

#[test]
fn a_founder_can_stop_an_open_proposal_before_anything_is_active() {
    for revoke in [false, true] {
        let w = World::new(&Setup::new(mode::USDC_ONLY));
        let t = Terms::new(mode::USDC_ONLY);
        w.propose("alice", "mandate-1", &t, w.now() + 100).unwrap();
        let stop = |who: &str| {
            let m = w.addr(who);
            outcome(if revoke {
                w.m().try_revoke_agent(&m)
            } else {
                w.m().try_pause(&m)
            })
        };
        assert_eq!(stop("mallory"), Err("NotMember"));
        assert_eq!(stop("bob"), Ok(()));
        assert_eq!(w.m().proposal(), None);
        assert_eq!(w.m().active(), None);
        assert!(w.m().all_approved(&Vec::new(&w.env)));
        assert!(!w.m().all_approved(&vec![&w.env, w.addr("alice")]));
    }
}

#[test]
fn a_lease_is_closed_once_by_its_holder_or_a_member() {
    let w = group(mode::USDC_ONLY);
    let id = w.lease(USDC);
    let close = |by: &Address, id: u64| outcome(w.a().try_close(by, &id));
    let revoke = |by: &Address, id: u64| outcome(w.a().try_revoke(by, &id));
    let (alice, mallory) = (w.addr("alice"), w.addr("mallory"));
    assert_eq!(close(&alice, id + 1), Err("NoLease"));
    assert_eq!(close(&mallory, id), Err("NotAllowed"));
    assert_eq!(revoke(&alice, id), Ok(()));
    assert_eq!(revoke(&alice, id), Err("AlreadyClosed"));
    assert_eq!(close(&w.agent, id), Ok(()));
    assert_eq!(close(&alice, id), Err("AlreadyClosed"));
    assert!(w.a().lease(&id).unwrap().revoked);
    // The mode takes no XLM.
    assert_eq!(
        outcome(w.a().try_open_root(&w.agent, &XLM)),
        Err("NotAllowed")
    );
}

#[test]
fn only_a_mixed_vault_has_a_price() {
    let w = group(mode::USDC_ONLY);
    assert_eq!(outcome(w.v().try_price()).map(|_| ()), Err("BadAsset"));
}

/// Sixteen holder places are taken, one by somebody who is no longer a member: the intent registers,
/// because the place may be free when the money arrives, and the arrival is refused until then.
#[test]
fn a_full_group_refuses_the_arrival_and_not_the_registration() {
    let names: std::vec::Vec<std::string::String> = (1..=16).map(|i| format!("m{i:02}")).collect();
    let mut setup = Setup::new(mode::USDC_ONLY);
    setup.members = names.clone();
    let mut t = Terms::new(mode::USDC_ONLY);
    t.members = names.clone();
    let w = World::active(&setup, &t);
    for n in &names {
        w.deposit(n, USDC, 10 * UNIT).unwrap();
    }
    t.members[15] = "new".to_string();
    w.propose("m01", "mandate-2", &t, w.now() + 100).unwrap();
    // The one left out holds shares, so their signature is needed too.
    for n in names.iter().chain(&t.members[15..]) {
        w.m().approve(&w.addr(n), &w.hash("mandate-2"));
    }
    w.m().activate(&w.hash("mandate-2"));
    let (member, receiver) = (w.addr("new"), Address::generate(&w.env));
    let nonce = w.key();
    let intent = Intent {
        id: intent_id(&w, &member, &receiver, &nonce),
        member: member.clone(),
        receiver: receiver.clone(),
        max_amount: 10 * UNIT,
        min_shares: 10_000,
        mandate_hash: w.hash("mandate-2"),
        expires_at: w.now() + 1_000,
    };
    w.v().register_intent(&intent, &nonce, &UNIT);
    assert!(!w.v().intent_live(&intent.id));
    w.mint(USDC, &receiver, 10 * UNIT);
    assert_eq!(
        outcome(w.v().try_deposit_from(&receiver, &intent.id, &UNIT)),
        Err("TooManyHolders")
    );
}

fn intent_id(
    w: &World,
    member: &Address,
    receiver: &Address,
    nonce: &soroban_sdk::BytesN<32>,
) -> soroban_sdk::BytesN<32> {
    use soroban_sdk::{xdr::ToXdr, Bytes};
    let mut b: Bytes = member.clone().to_xdr(&w.env);
    b.append(&receiver.clone().to_xdr(&w.env));
    b.append(&Bytes::from_array(&w.env, &nonce.to_array()));
    w.env.crypto().sha256(&b).into()
}

/// The one event `at` published in the last call: its name, how many topics follow the name, and the
/// names of its data fields.
fn published(w: &World, at: &Address) -> (std::string::String, usize, std::string::String) {
    let all = w.env.events().all().filter_by_contract(at);
    let [event] = all.events() else {
        panic!("{} events", all.events().len());
    };
    let ContractEventBody::V0(body) = &event.body;
    let ScVal::Symbol(name) = &body.topics[0] else {
        panic!("no name");
    };
    let ScVal::Map(Some(data)) = &body.data else {
        panic!("no data map");
    };
    let fields: std::vec::Vec<std::string::String> = data
        .iter()
        .map(|e| match &e.key {
            ScVal::Symbol(k) => k.to_utf8_string().unwrap(),
            other => panic!("{other:?}"),
        })
        .collect();
    (
        name.to_utf8_string().unwrap(),
        body.topics.len() - 1,
        fields.join(" "),
    )
}

/// Every state change publishes one event, named as the function, with the data of design 7.4.
#[track_caller]
fn expect(w: &World, at: &Address, name: &str, topics: usize, data: &str) {
    let mut fields: std::vec::Vec<&str> = data.split(' ').chain(["epoch", "mandate"]).collect();
    fields.retain(|f| !f.is_empty());
    fields.sort();
    assert_eq!(
        published(w, at),
        (name.to_string(), topics, fields.join(" "))
    );
}

#[test]
fn every_state_change_publishes_its_event() {
    let w = World::new(&Setup::new(mode::USDC_ONLY));
    let t = Terms::new(mode::USDC_ONLY);
    let (vault, mandate, authority) = (w.vault.clone(), w.mandate.clone(), w.authority.clone());
    let (alice, bob) = (w.addr("alice"), w.addr("bob"));
    w.propose("alice", "mandate-1", &t, w.now() + 100).unwrap();
    expect(
        &w,
        &mandate,
        "propose",
        1,
        "hash version proposed_at approval_deadline",
    );
    for m in MEMBERS {
        w.m().approve(&w.addr(m), &w.hash("mandate-1"));
        expect(&w, &mandate, "approve", 1, "hash");
    }
    w.m().activate(&w.hash("mandate-1"));
    expect(&w, &mandate, "activate", 0, "hash version");

    w.deposit("alice", USDC, 1_000 * UNIT).unwrap();
    expect(
        &w,
        &vault,
        "deposit",
        1,
        "payer asset amount shares priced value held lo_num lo_den hi_num hi_den op_id",
    );
    w.ratio("bob", 100 * UNIT, 0).unwrap();
    expect(
        &w,
        &vault,
        "deposit_ratio",
        1,
        "payer shares usdc xlm op_id",
    );

    let id = w.a().open_root(&w.agent, &USDC);
    expect(
        &w,
        &authority,
        "open_root",
        1,
        "lease asset budget expires_at",
    );
    let supply = w.ticket(action::SUPPLY, &w.pools["p"], USDC, 100 * UNIT);
    w.exec(&supply).unwrap();
    expect(
        &w,
        &vault,
        "execute",
        1,
        "lease action pool asset amount effect nonce snapshot_hash plan_hash",
    );
    // Most of the cash goes out, so that the exit queued below needs some of it back.
    let supply = w.ticket(action::SUPPLY, &w.pools["p"], USDC, 750 * UNIT);
    w.exec(&supply).unwrap();
    expect(
        &w,
        &authority,
        "consume",
        1,
        "lease action pool asset amount nonce",
    );

    let request = w.key();
    let half = w.v().shares(&alice) / 2;
    w.v()
        .request_redeem(&alice, &half, &0, &0, &(w.now() + 100), &request);
    expect(
        &w,
        &vault,
        "request_redeem",
        1,
        "id shares min_usdc min_xlm deadline",
    );
    w.v()
        .unwind_for_exit(&alice, &request, &w.pools["p"], &USDC);
    expect(&w, &vault, "unwind_for_exit", 1, "id pool asset received");
    w.v().release_excess(&alice, &request);
    expect(&w, &vault, "release_excess", 1, "id usdc xlm");
    w.v().process_redemption(&alice, &request);
    expect(&w, &vault, "process_redemption", 1, "id shares usdc xlm");
    let request = w.key();
    w.v()
        .request_redeem(&bob, &UNIT, &0, &0, &(w.now() + 100), &request);
    w.v().cancel_redeem(&bob, &bob, &request);
    expect(
        &w,
        &vault,
        "cancel_redeem",
        1,
        "caller id shares usdc_released xlm_released",
    );
    let forfeit: Vec<Leg> = Vec::new(&w.env);
    w.v()
        .redeem_in_kind(&bob, &UNIT, &0, &0, &forfeit, &w.key());
    expect(
        &w,
        &vault,
        "redeem_in_kind",
        1,
        "shares usdc xlm forfeit op_id",
    );

    let receiver = Address::generate(&w.env);
    let nonce = w.key();
    let intent = Intent {
        id: intent_id(&w, &alice, &receiver, &nonce),
        member: alice.clone(),
        receiver: receiver.clone(),
        max_amount: 10 * UNIT,
        min_shares: 10_000,
        mandate_hash: w.hash("mandate-1"),
        expires_at: w.now() + 1_000,
    };
    w.v().register_intent(&intent, &nonce, &UNIT);
    expect(
        &w,
        &vault,
        "register_intent",
        1,
        "id receiver max_amount min_amount min_shares expires_at",
    );
    w.mint(USDC, &receiver, 10 * UNIT);
    w.v().deposit_from(&receiver, &intent.id, &UNIT);
    expect(&w, &vault, "deposit_from", 1, "id receiver amount shares");
    let other = Address::generate(&w.env);
    let nonce = w.key();
    let second = Intent {
        id: intent_id(&w, &alice, &other, &nonce),
        receiver: other,
        ..intent
    };
    w.v().register_intent(&second, &nonce, &UNIT);
    w.v().cancel_intent(&alice, &second.id);
    expect(&w, &vault, "cancel_intent", 1, "id");

    w.a().revoke(&alice, &id);
    expect(&w, &authority, "revoke", 1, "lease spent");
    w.a().close(&alice, &id);
    expect(&w, &authority, "close", 1, "lease spent");
    w.m().pause(&alice);
    expect(&w, &mandate, "pause", 1, "proposal_removed");
    w.m().revoke_agent(&alice);
    expect(&w, &mandate, "revoke_agent", 1, "proposal_removed");

    // Reads and `keep_alive` publish nothing.
    w.v().keep_alive();
    assert!(w
        .env
        .events()
        .all()
        .filter_by_contract(&vault)
        .events()
        .is_empty());
}

#[test]
fn paying_out_a_former_holder_publishes_both_addresses() {
    let w = group(mode::USDC_ONLY);
    w.deposit("alice", USDC, 100 * UNIT).unwrap();
    w.deposit("dave", USDC, 100 * UNIT).unwrap();
    let mut t = Terms::new(mode::USDC_ONLY);
    t.members.retain(|m| m != "dave");
    // A version dave signed removes him; a later one he did not sign makes him payable.
    w.propose("alice", "mandate-2", &t, w.now() + 100).unwrap();
    for m in MEMBERS {
        w.m().approve(&w.addr(m), &w.hash("mandate-2"));
    }
    w.m().activate(&w.hash("mandate-2"));
    w.propose("alice", "mandate-3", &t, w.now() + 30 * 86_400)
        .unwrap();
    for m in &t.members {
        w.m().approve(&w.addr(m), &w.hash("mandate-3"));
    }
    w.at(w.now() + 7 * 86_400);
    w.m().activate(&w.hash("mandate-3"));
    w.at(w.now() + 7 * 86_400);
    w.v().pay_out_former(&w.addr("alice"), &w.addr("dave"));
    expect(&w, &w.vault, "pay_out_former", 2, "shares usdc xlm");
}
