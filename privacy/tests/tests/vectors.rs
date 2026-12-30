//! Fixed values a wallet written in another language must reproduce. They were
//! made by scripts/vectors.mjs with @stellar/stellar-sdk; here the harness, whose
//! bytes the pool accepts in every other test, gives the same.
use private_tests::*;
use soroban_sdk::{testutils::Ledger, xdr::ToXdr, Address, Bytes, BytesN, String, Vec};

const POOL: &str = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const TO: &str = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";
const RELAYER: &str = "GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC";

fn hex(b: &[u8]) -> std::string::String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn ext_and_the_exit_message_match_the_javascript() {
    let e = new_env();
    let network = e.crypto().sha256(&Bytes::from_slice(&e, b"Test SDF Network ; September 2015"));
    e.ledger().with_mut(|l| l.network_id = network.to_array());
    let pool = Address::from_str(&e, POOL);
    let to = Address::from_str(&e, TO);
    let sealed = Vec::from_array(&e, [BytesN::from_array(&e, &[0x11; 176]), BytesN::from_array(&e, &[0x22; 176])]);
    let mut side = Side {
        recipient: Some(to.clone()),
        relayer: Some(Address::from_str(&e, RELAYER)),
        fee: 10_000_000,
        deadline: 1_800_000_600,
        sealed: sealed.clone(),
        require_leaf: None,
    };
    let ext = private_circuit::wallet::be32(World::ext_of(&e, &pool, &side));
    assert_eq!(hex(&ext), "00cffc9a39d78a93d29a141bbb4c2da47dc073d5d18f866c5d637f11cc8d4a5e");

    let mut leaf = [7u8; 32];
    leaf[0] = 0;
    side = Side { recipient: None, relayer: None, fee: 0, require_leaf: Some(BytesN::from_array(&e, &leaf)), ..side };
    let ext = private_circuit::wallet::be32(World::ext_of(&e, &pool, &side));
    assert_eq!(hex(&ext), "00a828f42e5b2234164dbafe88ebfc1c505a56c035e5b2be12246f7f3a471f09");

    let mut rho = [0u8; 32];
    rho[31] = 5;
    let data: Bytes = (
        String::from_str(&e, "Sync open exit"),
        e.ledger().network_id(),
        pool,
        1u32,
        400_000_000u64,
        BytesN::from_array(&e, &rho),
        7u32,
        to,
    )
        .to_xdr(&e);
    assert_eq!(
        hex(&e.crypto().sha256(&data).to_array()),
        "458ad31fa9e5bec2a6a8c6b95c010a0323e084d8c1cd34cdd85c24e406268460"
    );
}
