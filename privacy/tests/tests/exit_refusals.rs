//! What the open exit refuses.
use private_tests::*;
use soroban_sdk::{testutils::Ledger, BytesN};

/// Ann's signed exit of her 100 XLM, to an address of her own.
fn ready() -> (One, Exit, soroban_sdk::Address) {
    let o = one();
    let home = o.w.somebody();
    let x = o.w.exit(&o.ann, XLM, &o.note, &home);
    o.w.e.set_auths(&[]);
    (o, x, home)
}

fn nothing_moved(o: &One) {
    assert_eq!(o.w.total(XLM), 1100 * UNIT as i128);
    assert_eq!(o.w.balance(XLM, &o.w.pool), 1100 * UNIT as i128);
}

#[test]
fn an_exit_works_once() {
    let (o, x, home) = ready();
    o.w.try_exit(&x).unwrap().unwrap();
    refused(o.w.try_exit(&x), Error::AlreadySpent);
    assert_eq!(o.w.balance(XLM, &home), 100 * UNIT as i128);
}

#[test]
fn a_private_spend_after_an_exit_is_refused() {
    let (o, x, _) = ready();
    let call = o.call(100 * UNIT, o.w.side(0, Some(o.w.somebody())));
    o.w.try_exit(&x).unwrap().unwrap();
    refused(o.w.client().try_transact(&call), Error::AlreadySpent);
    assert_eq!(o.w.total(XLM), 1000 * UNIT as i128);
}

#[test]
fn an_exit_of_a_spent_note_is_refused() {
    let mut o = one();
    let x = o.w.exit(&o.ann, XLM, &o.note, &o.w.somebody());
    let call = o.call(0, o.w.side(0, None));
    o.w.send(&call);
    refused(o.w.try_exit(&x), Error::AlreadySpent);
}

/// A stranger who has seen the call can only send it as it is, which pays the
/// person the owner named.
#[test]
fn a_changed_recipient_is_refused() {
    let (o, x, home) = ready();
    let thief = o.w.somebody();
    let mut copied = x.clone();
    copied.to = thief.clone();
    assert!(o.w.try_exit(&copied).is_err(), "altered `to`");
    nothing_moved(&o);
    o.w.try_exit(&x).unwrap().unwrap();
    assert_eq!(o.w.balance(XLM, &home), 100 * UNIT as i128);
    assert_eq!(o.w.balance(XLM, &thief), 0);
}

#[test]
fn a_wrong_signature_is_refused() {
    let (o, x, _) = ready();
    let thief = Wallet::new(77);
    let mut bad = x.clone();
    bad.to = o.w.somebody();
    // Signed by somebody else, with the owner's public key still named.
    bad.signature = o.w.sign_exit(&thief, &bad);
    assert!(o.w.try_exit(&bad).is_err(), "stranger's signature");
    let mut bad = x.clone();
    bad.signature = BytesN::from_array(&o.w.e, &[1; 64]);
    assert!(o.w.try_exit(&bad).is_err(), "nonsense signature");
    nothing_moved(&o);
}

/// Everything of the owner's but the exit key, signed with the stranger's own.
#[test]
fn a_strangers_own_exit_key_opens_nothing() {
    let (o, x, _) = ready();
    let thief = Wallet::new(77);
    let mut bad = x.clone();
    bad.to = o.w.somebody();
    bad.exit_pk = BytesN::from_array(&o.w.e, thief.exit.verifying_key().as_bytes());
    bad.signature = o.w.sign_exit(&thief, &bad);
    refused(o.w.try_exit(&bad), Error::UnknownRoot);
    nothing_moved(&o);
}

#[test]
fn any_changed_part_of_the_note_is_refused() {
    let (o, x, _) = ready();
    let e = &o.w.e;
    let flip = |v: &BytesN<32>| {
        let mut a = v.to_array();
        a[31] ^= 1;
        BytesN::from_array(e, &a)
    };
    let signed = |mut y: Exit| {
        y.signature = o.w.sign_exit(&o.ann, &y);
        y
    };
    let mut y = x.clone();
    y.amount += 1;
    refused(o.w.try_exit(&signed(y)), Error::UnknownRoot);
    let mut y = x.clone();
    y.asset = 2;
    refused(o.w.try_exit(&signed(y)), Error::UnknownRoot);
    let mut y = x.clone();
    y.position ^= 1;
    refused(o.w.try_exit(&signed(y)), Error::UnknownRoot);
    for part in 0..4 {
        let mut y = x.clone();
        match part {
            0 => y.rho = flip(&y.rho),
            1 => y.nk = flip(&y.nk),
            2 => y.pk_hash = flip(&y.pk_hash),
            _ => y.path.set(3, flip(&y.path.get_unchecked(3))),
        }
        refused(o.w.try_exit(&signed(y)), Error::UnknownRoot);
    }
    for short in [true, false] {
        let mut y = x.clone();
        if short {
            y.path.pop_back();
        } else {
            y.path.push_back(y.path.get_unchecked(0));
        }
        refused(o.w.try_exit(&signed(y)), Error::BadPath);
    }
    nothing_moved(&o);
}

#[test]
fn a_respelled_value_is_refused() {
    let (o, x, _) = ready();
    for part in 0..4 {
        for big in 0..3 {
            let mut y = x.clone();
            let v = match part {
                0 => y.rho.clone(),
                1 => y.nk.clone(),
                2 => y.pk_hash.clone(),
                _ => y.path.get_unchecked(0),
            };
            let v = match big {
                0 => plus_r(&o.w.e, &v, 1).unwrap(),
                1 => too_big(&o.w.e)[0].clone(),
                _ => too_big(&o.w.e)[1].clone(),
            };
            match part {
                0 => y.rho = v,
                1 => y.nk = v,
                2 => y.pk_hash = v,
                _ => y.path.set(0, v),
            }
            y.signature = o.w.sign_exit(&o.ann, &y);
            refused(o.w.try_exit(&y), Error::NotBelowField);
        }
    }
    nothing_moved(&o);
}

#[test]
fn a_value_plus_2_to_128_is_refused() {
    let (o, x, _) = ready();
    for part in 0..4 {
        let mut y = x.clone();
        let fix = |v: &BytesN<32>| plus_2_128(&o.w.e, v).unwrap_or_else(|| too_big(&o.w.e)[1].clone());
        match part {
            0 => y.rho = fix(&y.rho),
            1 => y.nk = fix(&y.nk),
            2 => y.pk_hash = fix(&y.pk_hash),
            _ => y.path.set(0, fix(&y.path.get_unchecked(0))),
        }
        y.signature = o.w.sign_exit(&o.ann, &y);
        assert!(o.w.try_exit(&y).is_err(), "part {part}");
    }
    nothing_moved(&o);
}

/// Position plus 2^20 walks the same path but would give another nullifier:
/// the same note paid twice.
#[test]
fn a_position_past_the_tree_is_refused() {
    let (o, x, home) = ready();
    o.w.try_exit(&x).unwrap().unwrap();
    for extra in [1u32 << 20, 1 << 31] {
        let mut again = x.clone();
        again.position += extra;
        again.signature = o.w.sign_exit(&o.ann, &again);
        refused(o.w.try_exit(&again), Error::BadPath);
    }
    assert_eq!(o.w.balance(XLM, &home), 100 * UNIT as i128);
}

#[test]
fn a_signature_for_one_pool_or_network_is_useless_on_another() {
    let (o, x, _) = ready();
    let mut other = o.w.twin();
    other.e.mock_all_auths();
    other.fund(&Wallet::new(9), XLM, 1000 * UNIT, 900);
    other.fund(&o.ann, XLM, 100 * UNIT, 11);
    assert!(other.try_exit(&x).is_err(), "another pool");
    o.w.e.ledger().with_mut(|l| l.network_id = [8; 32]);
    assert!(o.w.try_exit(&x).is_err(), "another network");
    o.w.e.ledger().with_mut(|l| l.network_id = [7; 32]);
    o.w.try_exit(&x).unwrap().unwrap();
}

#[test]
fn an_exit_of_nothing_is_refused() {
    let mut w = World::new();
    let ann = Wallet::new(1);
    // A zero note can only be made by a private spend.
    let call = w.spend(&ann, XLM, [None, None], [(0, ann.oc(5)), (0, ann.oc(6))], 0, w.side(0, None));
    w.send(&call);
    let note = w.made(0, 0, 5);
    let x = w.exit(&ann, XLM, &note, &w.somebody());
    refused(w.try_exit(&x), Error::ZeroAmount);
}

#[test]
fn the_pool_is_never_paid_to_itself() {
    let o = one();
    let x = o.w.exit(&o.ann, XLM, &o.note, &o.w.pool);
    refused(o.w.try_exit(&x), Error::PayToSelf);
}

/// An exit needs a root the pool still remembers; a path brought up to date
/// works however old the note is.
#[test]
fn an_old_note_leaves_with_a_fresh_path() {
    let mut o = one();
    let stale = o.w.exit(&o.ann, XLM, &o.note, &o.w.somebody());
    for i in 0..128 {
        o.w.fund(&Wallet::new(9), XLM, UNIT, 2000 + i);
    }
    refused(o.w.try_exit(&stale), Error::UnknownRoot);
    let fresh = o.w.exit(&o.ann, XLM, &o.note, &o.w.somebody());
    o.w.try_exit(&fresh).unwrap().unwrap();
}
