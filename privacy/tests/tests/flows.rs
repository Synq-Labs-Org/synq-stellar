//! Honest use, end to end, and what it costs.
use private_tests::*;
use soroban_sdk::testutils::Ledger;

/// A wallet with 100 XLM and 40 XLM notes, and other people's money around.
fn start() -> (World, Wallet, Wallet, [private_circuit::wallet::Note; 2]) {
    let mut w = World::new();
    let (ann, bob) = (Wallet::new(1), Wallet::new(2));
    w.fund(&Wallet::new(9), XLM, 1000 * UNIT, 900);
    let a = w.fund(&ann, XLM, 100 * UNIT, 11);
    w.measure_last("pay_in");
    let b = w.fund(&ann, XLM, 40 * UNIT, 12);
    (w, ann, bob, [a, b])
}

#[test]
fn pay_in_pay_privately_take_out_and_leave() {
    let (mut w, ann, bob, [a, b]) = start();
    assert_eq!(w.total(XLM), 1140 * UNIT as i128);

    // Private payment: 70 to bob, 70 change.
    let outs = [(70 * UNIT, bob.oc(21)), (70 * UNIT, ann.oc(22))];
    let call = w.spend(&ann, XLM, [Some(w.fresh(a)), Some(w.fresh(b))], outs, 0, w.side(0, None));
    let at = w.send(&call) as u64;
    w.measure_last("transact private");
    assert_eq!(w.total(XLM), 1140 * UNIT as i128, "nothing left the pool");
    assert_eq!(w.client().note(&(at as u32)).sealed, sealed(&w.e, 1));
    assert_eq!(w.client().note(&(at as u32 + 1)).sealed, sealed(&w.e, 2));
    assert_eq!(w.client().note(&(at as u32)).leaf, call.inputs.get_unchecked(3));
    assert!(w.client().is_spent(&call.inputs.get_unchecked(1)));

    // Bob takes 30 out, 1 of it for the relayer, keeps 40.
    let note = w.made(at, 70 * UNIT, 21);
    let recipient = w.somebody();
    let side = w.side(UNIT, Some(recipient.clone()));
    let relayer = side.relayer.clone().unwrap();
    let outs = [(40 * UNIT, bob.oc(31)), (0, bob.oc(32))];
    let call = w.spend(&bob, XLM, [Some(note), None], outs, 30 * UNIT, side);
    let at = w.send(&call) as u64;
    w.measure_last("transact payout and fee");
    assert_eq!(w.balance(XLM, &recipient), 29 * UNIT as i128);
    assert_eq!(w.balance(XLM, &relayer), UNIT as i128);
    assert_eq!(w.total(XLM), 1110 * UNIT as i128);

    // Bob leaves in the open with the 40; a stranger may carry it.
    let note = w.made(at, 40 * UNIT, 31);
    let home = w.somebody();
    let x = w.exit(&bob, XLM, &note, &home);
    w.e.set_auths(&[]);
    w.try_exit(&x).unwrap().unwrap();
    w.measure("open_exit");
    assert_eq!(w.balance(XLM, &home), 40 * UNIT as i128);
    assert_eq!(w.total(XLM), 1070 * UNIT as i128);
    assert_eq!(w.balance(XLM, &w.pool), w.total(XLM));
    w.client().keep_alive(&0, &64);
    w.measure("keep_alive");
    assert_eq!(w.client().count() as usize, w.leaves.len());
}

#[test]
fn a_note_paid_in_leaves_by_the_open_exit_and_both_assets_stay_apart() {
    let (mut w, ann, _, [a, _]) = start();
    let d = w.fund(&ann, USD, 55 * UNIT, 13);
    let home = w.somebody();
    let x = w.exit(&ann, USD, &d, &home);
    w.try_exit(&x).unwrap().unwrap();
    assert_eq!(w.balance(USD, &home), 55 * UNIT as i128);
    assert_eq!(w.total(USD), 0);
    assert_eq!(w.total(XLM), 1140 * UNIT as i128);
    let x = w.exit(&ann, XLM, &a, &home);
    w.try_exit(&x).unwrap().unwrap();
    assert_eq!(w.balance(XLM, &home), 100 * UNIT as i128);
}

#[test]
fn two_sides_swap_xlm_for_dollars() {
    let (mut w, ann, _, [a, _]) = start();
    let maker = Wallet::new(3);
    let d = w.fund(&maker, USD, 500 * UNIT, 41);
    let (first, second) = swap_calls(&w, &ann, &maker, a, d);
    let at = w.client().swap(&first, &second);
    w.measure("swap");
    w.follow(&[&first, &second]);
    assert_eq!(at as usize, w.leaves.len() - 4);
    for i in 0..4 {
        assert_eq!(w.client().note(&(at + i)).sealed, sealed(&w.e, 1 + (i % 2) as u8));
    }
    assert_eq!((w.total(XLM), w.total(USD)), (1140 * UNIT as i128, 500 * UNIT as i128));
    // Each side holds what it asked for and can spend it.
    let got = w.made(at as u64, 100 * UNIT, 52);
    let home = w.somebody();
    let x = w.exit(&maker, XLM, &got, &home);
    w.try_exit(&x).unwrap().unwrap();
    assert_eq!(w.balance(XLM, &home), 100 * UNIT as i128);
}

/// Ann gives 100 XLM for 25 dollars. Each demands the note meant for them.
fn swap_calls(
    w: &World,
    ann: &Wallet,
    maker: &Wallet,
    a: private_circuit::wallet::Note,
    d: private_circuit::wallet::Note,
) -> (Call, Call) {
    use private_circuit::wallet::leaf;
    let to_ann = (25 * UNIT, ann.oc(51));
    let to_maker = (100 * UNIT, maker.oc(52));
    let mut side = w.side(0, None);
    side.require_leaf = Some(be(&w.e, leaf(USD, to_ann.0, to_ann.1)));
    let first =
        w.spend(ann, XLM, [Some(w.fresh(a)), None], [to_maker, (0, ann.oc(53))], 0, side);
    let mut side = w.side(0, None);
    side.require_leaf = Some(be(&w.e, leaf(XLM, to_maker.0, to_maker.1)));
    let second = w.spend(
        maker,
        USD,
        [Some(w.fresh(d)), None],
        [to_ann, (475 * UNIT, maker.oc(54))],
        0,
        side,
    );
    (first, second)
}

/// The largest amounts there are add up without wrapping.
#[test]
fn the_largest_amounts_do_not_wrap() {
    let mut w = World::new();
    let big = Wallet::new(4);
    let huge = i128::from(u64::MAX) * 2;
    w.pool = World::deploy(&w.e, &w.tokens, &w.pauser, huge, huge);
    let a = w.fund(&big, XLM, u64::MAX, 1);
    let b = w.fund(&big, XLM, u64::MAX, 2);
    assert_eq!(w.total(XLM), huge);
    let outs = [(u64::MAX, big.oc(3)), (0, big.oc(4))];
    let home = w.somebody();
    let side = w.side(0, Some(home.clone()));
    let call = w.spend(&big, XLM, [Some(w.fresh(a)), Some(b)], outs, u64::MAX, side);
    w.send(&call);
    assert_eq!(w.balance(XLM, &home), i128::from(u64::MAX));
    assert_eq!(w.total(XLM), i128::from(u64::MAX));
}

/// A full ring of old roots: every insert also drops one.
#[test]
fn costs_with_a_full_root_ring() {
    let mut w = World::new();
    let ann = Wallet::new(1);
    let maker = Wallet::new(3);
    let a = w.fund(&ann, XLM, 100 * UNIT, 11);
    let d = w.fund(&maker, USD, 500 * UNIT, 41);
    for i in 0..130 {
        w.fund(&ann, XLM, UNIT, 1000 + i);
    }
    w.e.ledger().with_mut(|l| l.sequence_number += 1);
    w.fund(&ann, XLM, UNIT, 2000);
    w.measure_last("pay_in, full ring");
    let (first, second) = swap_calls(&w, &ann, &maker, a, d);
    w.client().swap(&first, &second);
    w.measure("swap, full ring");
    w.follow(&[&first, &second]);
    let note = w.made(w.leaves.len() as u64 - 4, 100 * UNIT, 52);
    let home = w.somebody();
    let side = w.side(UNIT, Some(home));
    let call = w.spend(&maker, XLM, [Some(note), None], [(0, maker.oc(1)), (0, maker.oc(2))], 100 * UNIT, side);
    w.send(&call);
    w.measure_last("transact payout and fee, full ring");
}
