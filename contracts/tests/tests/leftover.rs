//! Borrowed second-asset tokens in the vault: they can repay the debt, and what is left once it is
//! gone returns to the sole founder. Nothing else can be taken out this way.
use soroban_sdk::{
    testutils::Address as _,
    token::{StellarAssetClient, TokenClient},
    Address, Vec,
};
use sync_common::{action, PoolRule};
use sync_tests::venue_fixture::{FixtureReserve, FixtureVenue};
use sync_tests::*;

/// One member, 500 supplied as collateral, 10 of the second asset borrowed and held, then paused.
fn borrowed(members: u32) -> (H, u64) {
    let h = H::with(Opts {
        members,
        debt_asset_is_base: Some(false),
        ..Opts::default()
    });
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    h.exec(&h.ticket(root, action::BORROW, 10 * UNIT));
    h.pause(&h.members[0]);
    (h, root)
}

fn fund(h: &H, to: &Address, amount: i128) {
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &h.other_asset).mint(to, &amount);
    h.no_auth();
}

fn held(h: &H) -> i128 {
    TokenClient::new(&h.env, &h.other_asset).balance(&h.vault)
}

#[test]
fn leftover_held_borrowed_tokens_repay_without_touching_idle() {
    let (h, _) = borrowed(1);
    let m = h.members[0].clone();
    assert_eq!(
        code(h.try_repay(&m, &h.pool, &h.other_asset, 10 * UNIT + 1, false)),
        325
    );
    assert_eq!(
        h.try_repay(&m, &h.pool, &h.other_asset, 10 * UNIT, false)
            .unwrap()
            .unwrap(),
        10 * UNIT
    );
    assert_eq!(held(&h), 0);
    // All of the base cash that was not supplied is still tracked.
    assert_eq!(h.val().idle, 500 * UNIT);
}

#[test]
fn leftover_returns_to_the_sole_founder_only_once_the_debt_is_gone() {
    let (h, _) = borrowed(1);
    let m = h.members[0].clone();
    // Repaid from the wallet first: the borrowed tokens are left over.
    fund(&h, &m, 10 * UNIT);
    h.try_repay(&m, &h.pool, &h.other_asset, 10 * UNIT, true)
        .unwrap()
        .unwrap();
    assert_eq!(held(&h), 10 * UNIT);
    let stranger = Address::generate(&h.env);
    assert_eq!(
        code(h.try_repay(&stranger, &h.pool, &h.other_asset, UNIT, false)),
        302
    );
    assert_eq!(
        code(h.try_repay(&m, &h.pool, &h.other_asset, 10 * UNIT + 1, false)),
        325
    );
    let wallet = TokenClient::new(&h.env, &h.other_asset).balance(&m);
    assert_eq!(
        h.try_repay(&m, &h.pool, &h.other_asset, 10 * UNIT, false)
            .unwrap()
            .unwrap(),
        0
    );
    assert_eq!(held(&h), 0);
    assert_eq!(
        TokenClient::new(&h.env, &h.other_asset).balance(&m),
        wallet + 10 * UNIT
    );
}

#[test]
fn leftover_stays_while_another_pool_owes_and_is_never_the_base_asset() {
    let (h, _) = borrowed(1);
    let m = h.members[0].clone();
    // pool2 owes nothing, but the vault does in pool: nothing is handed out.
    assert_eq!(
        code(h.try_repay(&m, &h.pool2, &h.other_asset, UNIT, false)),
        328
    );
    assert_eq!(held(&h), 10 * UNIT);
    assert_eq!(code(h.try_repay(&m, &h.pool, &h.asset, UNIT, false)), 326);
}

#[test]
fn leftover_is_only_the_debt_asset_of_the_mandate() {
    let h = H::with(Opts {
        members: 1,
        ..Opts::default()
    });
    h.deposit(&h.members[0], 100 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 50 * UNIT));
    fund(&h, &h.vault, UNIT);
    // No debt rule: a donated token is not handed to anyone.
    assert_eq!(
        code(h.try_repay(&h.members[0], &h.pool, &h.other_asset, UNIT, false)),
        326
    );
    assert_eq!(held(&h), UNIT);
}

/// A venue whose receipt is the second asset: its holding is a position, not spare tokens.
#[test]
fn leftover_and_repayment_never_spend_a_venue_receipt() {
    let h = H::with(Opts {
        members: 1,
        debt_asset_is_base: Some(false),
        activate: false,
        ..Opts::default()
    });
    let venue = Address::generate(&h.env);
    let reserve = h.env.register(FixtureReserve, (venue.clone(),));
    h.env.register_at(
        &venue,
        FixtureVenue,
        (
            h.vault.clone(),
            h.asset.clone(),
            h.other_asset.clone(),
            reserve,
        ),
    );
    h.env.mock_all_auths();
    StellarAssetClient::new(&h.env, &h.other_asset).set_admin(&venue);
    h.env.set_auths(&[]);
    let mut all = [venue.clone(), h.pool.clone(), h.pool2.clone()];
    all.sort();
    let mut p = h.params(1);
    let mut rules = Vec::new(&h.env);
    for pool in all {
        rules.push_back(PoolRule {
            wasm_hash: h.wasm_hash(&pool),
            pool,
            max_exposure_bps: 9_000,
        });
    }
    p.pools = rules;
    h.activate(&p);
    let m = h.members[0].clone();
    h.deposit(&m, 1_000 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY_COLLATERAL, 500 * UNIT));
    let mut t = h.ticket(root, action::ENTER, 100 * UNIT);
    t.pool = venue.clone();
    h.exec(&t);
    h.exec(&h.ticket(root, action::BORROW, 10 * UNIT));
    let all = held(&h);
    assert_eq!(all, 110 * UNIT);
    // With debt: the receipt cannot repay it.
    assert_eq!(
        code(h.try_repay(&m, &h.pool, &h.other_asset, UNIT, false)),
        330
    );
    // Without debt: it cannot be handed back either.
    fund(&h, &m, 10 * UNIT);
    h.try_repay(&m, &h.pool, &h.other_asset, 10 * UNIT, true)
        .unwrap()
        .unwrap();
    assert_eq!(
        code(h.try_repay(&m, &h.pool, &h.other_asset, UNIT, false)),
        326
    );
    assert_eq!(held(&h), all);
}

/// A debt rule in the base asset must not turn this into a way to move the vault's cash.
#[test]
fn leftover_is_never_the_base_asset() {
    let h = H::with(Opts {
        members: 1,
        debt_asset_is_base: Some(true),
        ..Opts::default()
    });
    h.deposit(&h.members[0], 100 * UNIT);
    let root = h.open_root();
    h.exec(&h.ticket(root, action::SUPPLY, 50 * UNIT));
    assert_eq!(
        code(h.try_repay(&h.members[0], &h.pool, &h.asset, UNIT, false)),
        326
    );
    assert_eq!(h.val().idle, 50 * UNIT);
}
