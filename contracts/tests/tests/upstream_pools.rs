//! The pinned upstream Blend v2 WASM deployed in the local host: factory, backstop and `count` pools, each
//! with a USDC and an XLM reserve. Follows blend-contract-sdk ab850bc src/testutils.rs (MIT). Fetch the
//! WASM first: tests/wasm/fetch-wasm.sh.

// Upstream fixture amounts are written as units_7decimals.
#![allow(clippy::inconsistent_digit_grouping, clippy::too_many_arguments)]

use soroban_sdk::{
    testutils::{Address as _, BytesN as _},
    token::StellarAssetClient,
    vec, Address, BytesN, Env, String, Symbol, Vec,
};

pub mod pool {
    soroban_sdk::contractimport!(file = "./wasm/pool.wasm");
}
pub mod backstop {
    soroban_sdk::contractimport!(file = "./wasm/backstop.wasm");
}
pub mod emitter {
    soroban_sdk::contractimport!(file = "./wasm/emitter.wasm");
}
pub mod factory {
    soroban_sdk::contractimport!(file = "./wasm/pool_factory.wasm");
}
pub mod comet {
    soroban_sdk::contractimport!(file = "./wasm/comet.wasm");
}
pub mod oracle {
    soroban_sdk::contractimport!(file = "./wasm/oracle.wasm");
}

/// Returns the pools and their price fixture. Needs every authorisation mocked.
pub fn deploy_pools(
    e: &Env,
    admin: &Address,
    usdc: &Address,
    xlm: &Address,
    count: u32,
) -> (std::vec::Vec<Address>, Address) {
    deploy_priced(e, admin, usdc, xlm, count, None, true)
}

/// As `deploy_pools`, reading prices from `source` where one is given. With `backed` false nothing is put
/// behind the pools: they stay on ice, which takes supply and pays it back but lends to nobody.
pub fn deploy_priced(
    e: &Env,
    admin: &Address,
    usdc: &Address,
    xlm: &Address,
    count: u32,
    source: Option<Address>,
    backed: bool,
) -> (std::vec::Vec<Address>, Address) {
    let sac = || {
        e.register_stellar_asset_contract_v2(admin.clone())
            .address()
    };
    let (blnd, lp_usdc) = (sac(), sac());

    let emitter_id = e.register(emitter::WASM, ());
    let backstop_id = Address::generate(e);
    let factory_id = Address::generate(e);
    let comet_id = e.register(comet::WASM, ());
    // Each pool needs its own backstop deposit.
    let scale = count.div_ceil(4) as i128;
    StellarAssetClient::new(e, &blnd).mint(admin, &(1_000_0000000 * 2001 * scale));
    StellarAssetClient::new(e, &lp_usdc).mint(admin, &(25_0000000 * 2001 * scale));
    let lp = comet::Client::new(e, &comet_id);
    lp.init(
        admin,
        &vec![e, blnd.clone(), lp_usdc.clone()],
        &vec![e, 8000000, 2000000],
        &vec![e, 1_000_0000000, 25_0000000],
        &30000,
    );
    lp.join_pool(
        &(199_900_0000000 * scale + 100_0000000 * (scale - 1)),
        &vec![e, 1_000_0000000 * 2000 * scale, 25_0000000 * 2000 * scale],
        admin,
    );
    StellarAssetClient::new(e, &blnd).set_admin(&emitter_id);
    emitter::Client::new(e, &emitter_id).initialize(&blnd, &backstop_id, &comet_id);
    e.register_at(
        &backstop_id,
        backstop::WASM,
        (
            comet_id,
            emitter_id,
            blnd.clone(),
            lp_usdc,
            factory_id.clone(),
            Vec::<(Address, i128)>::new(e),
        ),
    );
    let pool_hash = e.deployer().upload_contract_wasm(pool::WASM);
    e.register_at(
        &factory_id,
        factory::WASM,
        (factory::PoolInitMeta {
            backstop: backstop_id.clone(),
            blnd_id: blnd,
            pool_hash,
        },),
    );

    let oracle_id = e.register(oracle::WASM, ());
    let o = oracle::Client::new(e, &oracle_id);
    o.set_data(
        admin,
        &oracle::Asset::Other(Symbol::new(e, "USD")),
        &vec![
            e,
            oracle::Asset::Stellar(usdc.clone()),
            oracle::Asset::Stellar(xlm.clone()),
        ],
        &7,
        &300,
    );
    o.set_price(&vec![e, 1_0000000, 1_0000000], &e.ledger().timestamp());

    let deploy = || {
        let pool_id = factory::Client::new(e, &factory_id).deploy(
            admin,
            &String::from_str(e, "test"),
            &BytesN::<32>::random(e),
            source.as_ref().unwrap_or(&oracle_id),
            &1000000,
            &4,
            &0,
        );
        let p = pool::Client::new(e, &pool_id);
        let cfg = pool::ReserveConfig {
            decimals: 7,
            c_factor: 9000000,
            l_factor: 9000000,
            util: 7500000,
            max_util: 9500000,
            r_base: 100000,
            r_one: 500000,
            r_two: 5000000,
            r_three: 15000000,
            reactivity: 20,
            index: 0,
            supply_cap: 100_000_000_0000000,
            enabled: true,
        };
        for a in [usdc, xlm] {
            p.queue_set_reserve(a, &cfg);
            p.set_reserve(a);
        }
        if backed {
            backstop::Client::new(e, &backstop_id).deposit(admin, &pool_id, &50_000_0000000);
        }
        p.set_status(&3);
        assert_eq!(p.update_status(), if backed { 1 } else { 3 });
        pool_id
    };
    let pools: std::vec::Vec<Address> = (0..count).map(|_| deploy()).collect();
    (pools, oracle_id)
}
