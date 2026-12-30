//! The vault's own borrow guard. With the real authority a mandate without a DebtRule never gets a lease that can borrow,
//! so `ActionNotAllowed` (219) answers first; here the authority is a stand-in that lets every ticket through.

use soroban_sdk::{contract, contractimpl, Env};
use sync_common::{action, Ticket};
use sync_tests::*;

#[contract]
struct OpenAuthority;

#[contractimpl]
impl OpenAuthority {
    pub fn consume(_env: Env, _ticket: Ticket) {}
}

#[test]
fn p08_t04_vault_refuses_borrow_without_a_debt_rule() {
    let h = H::new();
    h.deposit(&h.members[0], 1_000 * UNIT);
    let root = h.open_root();
    let ticket = h.ticket(root, action::BORROW, UNIT);
    let debt_before = h.val().debt;
    h.env.register_at(&h.authority, OpenAuthority, ());
    assert_eq!(code(h.try_exec(&ticket)), 335);
    assert_eq!(h.val().debt, debt_before);
}
