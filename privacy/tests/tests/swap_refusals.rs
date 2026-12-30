//! What `swap` and a swap half refuse.
use private_circuit::wallet::{leaf, Note};
use private_tests::*;

struct Two {
    o: One,
    maker: Wallet,
    dollars: Note,
}

fn two() -> Two {
    let mut o = one();
    let maker = Wallet::new(3);
    let dollars = o.w.fund(&maker, USD, 500 * UNIT, 41);
    Two { o, maker, dollars }
}

impl Two {
    /// The leaf that pays `who` 25 dollars, or 100 XLM.
    fn wanted(&self, who: &Wallet, asset: u64) -> (u64, private_circuit::Fr, private_circuit::Fr) {
        let (amount, rho) = if asset == XLM { (100 * UNIT, 52) } else { (25 * UNIT, 51) };
        (amount, who.oc(rho), leaf(asset, amount, who.oc(rho)))
    }
    /// Ann's half: gives 100 XLM, demands `need`.
    fn ann(&self, need: Option<private_circuit::Fr>) -> Call {
        let (amount, oc, _) = self.wanted(&self.maker, XLM);
        let mut side = self.o.w.side(0, None);
        side.require_leaf = need.map(|n| be(&self.o.w.e, n));
        self.o.w.spend(&self.o.ann, XLM, [Some(self.o.w.fresh(self.o.note)), None], [(amount, oc), (0, self.o.ann.oc(53))], 0, side)
    }
    /// The maker's half: gives 25 dollars to Ann, demands `need`.
    fn maker(&self, need: Option<private_circuit::Fr>) -> Call {
        let (amount, oc, _) = self.wanted(&self.o.ann, USD);
        let mut side = self.o.w.side(0, None);
        side.require_leaf = need.map(|n| be(&self.o.w.e, n));
        self.o.w.spend(&self.maker, USD, [Some(self.o.w.fresh(self.dollars)), None], [(amount, oc), (475 * UNIT, self.maker.oc(54))], 0, side)
    }
    fn honest(&self) -> (Call, Call) {
        let ann = self.ann(Some(self.wanted(&self.o.ann, USD).2));
        let maker = self.maker(Some(self.wanted(&self.maker, XLM).2));
        (ann, maker)
    }
}

#[test]
fn half_a_swap_sent_alone_is_refused() {
    let t = two();
    let (ann, maker) = t.honest();
    refused(t.o.w.client().try_transact(&ann), Error::ConditionNotAllowed);
    refused(t.o.w.client().try_transact(&maker), Error::ConditionNotAllowed);
    t.o.w.client().swap(&ann, &maker);
}

#[test]
fn a_swap_side_cannot_be_stripped_of_its_condition() {
    let t = two();
    let (mut ann, _) = t.honest();
    ann.side.require_leaf = None;
    refused(t.o.w.client().try_transact(&ann), Error::BadProof);
}

#[test]
fn both_sides_need_a_condition() {
    let t = two();
    let (ann, _) = t.honest();
    let bare = t.maker(None);
    refused(t.o.w.client().try_swap(&ann, &bare), Error::ConditionMissing);
    refused(t.o.w.client().try_swap(&bare, &ann), Error::ConditionMissing);
}

/// A side whose condition is met by its own output gives its money for nothing.
#[test]
fn a_side_that_demands_its_own_leaf_is_refused() {
    let t = two();
    let own = t.wanted(&t.maker, XLM).2; // what Ann herself makes
    let ann = t.ann(Some(own));
    let maker = t.maker(Some(own));
    refused(t.o.w.client().try_swap(&ann, &maker), Error::ConditionUnmet);
    refused(t.o.w.client().try_swap(&maker, &ann), Error::ConditionUnmet);
}

#[test]
fn a_demand_the_other_side_does_not_meet_is_refused() {
    let t = two();
    let (ann, _) = t.honest();
    let short = t.o.w.spend(
        &t.maker,
        USD,
        [Some(t.o.w.fresh(t.dollars)), None],
        [(24 * UNIT, t.o.ann.oc(51)), (476 * UNIT, t.maker.oc(54))],
        0,
        {
            let mut side = t.o.w.side(0, None);
            side.require_leaf = Some(be(&t.o.w.e, t.wanted(&t.maker, XLM).2));
            side
        },
    );
    refused(t.o.w.client().try_swap(&ann, &short), Error::ConditionUnmet);
}

/// Whoever holds Ann's half can only complete it by paying exactly what she
/// asked; what she gives still goes where she said.
#[test]
fn a_stranger_cannot_redirect_a_swap_half() {
    let mut t = two();
    let stranger = Wallet::new(8);
    let theirs = t.o.w.fund(&stranger, USD, 25 * UNIT, 70);
    let ann = t.ann(Some(t.wanted(&t.o.ann, USD).2));
    // The stranger's half demands one of Ann's outputs and asks nothing more.
    let mut side = t.o.w.side(0, None);
    side.require_leaf = Some(ann.inputs.get_unchecked(4));
    let other = t.o.w.spend(
        &stranger,
        USD,
        [Some(t.o.w.fresh(theirs)), None],
        [(25 * UNIT, t.o.ann.oc(51)), (0, stranger.oc(1))],
        0,
        side,
    );
    t.o.w.client().swap(&ann, &other);
    t.o.w.follow(&[&ann, &other]);
    // Ann paid the maker, as she signed, and has her 25 dollars.
    let at = t.o.w.leaves.len() as u64 - 2;
    let got = t.o.w.made(at, 25 * UNIT, 51);
    let home = t.o.w.somebody();
    let x = t.o.w.exit(&t.o.ann, USD, &got, &home);
    t.o.w.try_exit(&x).unwrap().unwrap();
}

#[test]
fn neither_side_of_a_swap_pays_out_in_the_open() {
    let t = two();
    let (_, maker) = t.honest();
    let mut side = t.o.w.side(0, Some(t.o.w.somebody()));
    side.require_leaf = Some(be(&t.o.w.e, t.wanted(&t.o.ann, USD).2));
    let (amount, oc, _) = t.wanted(&t.maker, XLM);
    let ann = t.o.w.spend(&t.o.ann, XLM, [Some(t.o.w.fresh(t.o.note)), None], [(amount - UNIT, oc), (0, t.o.ann.oc(53))], UNIT, side);
    refused(t.o.w.client().try_swap(&ann, &maker), Error::SwapPaysOut);
    refused(t.o.w.client().try_swap(&maker, &ann), Error::SwapPaysOut);
}

#[test]
fn a_side_cannot_be_both_sides() {
    let t = two();
    let mut side = t.o.w.side(0, None);
    side.require_leaf = Some(be(&t.o.w.e, t.wanted(&t.maker, XLM).2));
    let (amount, oc, _) = t.wanted(&t.maker, XLM);
    let selfish = t.o.w.spend(&t.o.ann, XLM, [Some(t.o.w.fresh(t.o.note)), None], [(amount, oc), (0, t.o.ann.oc(53))], 0, side);
    refused(t.o.w.client().try_swap(&selfish, &selfish), Error::AlreadySpent);
}

#[test]
fn a_demanded_leaf_must_be_below_the_field_size() {
    let t = two();
    let (mut ann, maker) = t.honest();
    ann.side.require_leaf = plus_r(&t.o.w.e, &ann.side.require_leaf.unwrap(), 1);
    refused(t.o.w.client().try_swap(&ann, &maker), Error::NotBelowField);
}

/// A swap is one thing: a spent note on one side undoes both.
#[test]
fn a_swap_with_one_spent_side_changes_nothing() {
    let mut t = two();
    let (ann, maker) = t.honest();
    let mut side = t.o.w.side(0, Some(t.o.w.somebody()));
    side.deadline += 1;
    let spent = t.o.w.spend(&t.maker, USD, [Some(t.o.w.fresh(t.dollars)), None], [(0, t.maker.oc(1)), (0, t.maker.oc(2))], 500 * UNIT, side);
    t.o.w.send(&spent);
    let before = t.o.w.client().count();
    refused(t.o.w.client().try_swap(&ann, &maker), Error::AlreadySpent);
    assert_eq!(t.o.w.client().count(), before);
    assert!(!t.o.w.client().is_spent(&ann.inputs.get_unchecked(1)));
}
