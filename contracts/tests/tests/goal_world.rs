//! A goal vault beside an asset group, and terms by member name.

use asset_common::USDC;
use soroban_sdk::{Address, BytesN, InvokeError, Vec};
use sync_goal_vault::{Error, GoalVault, GoalVaultClient, Terms};
use sync_tests::UNIT;

use crate::asset_world::*;

pub const DAY: u64 = 86_400;
pub const WEEK: u64 = 7 * DAY;

pub struct G {
    pub w: World,
    pub at: Address,
}

pub fn name(code: u32) -> &'static str {
    const ALL: [(Error, &str); 18] = [
        (Error::BadMembers, "BadMembers"),
        (Error::BadPayee, "BadPayee"),
        (Error::BadTarget, "BadTarget"),
        (Error::BadDeadline, "BadDeadline"),
        (Error::BadDecimals, "BadDecimals"),
        (Error::Exists, "Exists"),
        (Error::NoGoal, "NoGoal"),
        (Error::NotOpen, "NotOpen"),
        (Error::DeadlinePassed, "DeadlinePassed"),
        (Error::NotMember, "NotMember"),
        (Error::BadAmount, "BadAmount"),
        (Error::OverTarget, "OverTarget"),
        (Error::TransferMismatch, "TransferMismatch"),
        (Error::Committed, "Committed"),
        (Error::NotEnough, "NotEnough"),
        (Error::NotFull, "NotFull"),
        (Error::NotMissed, "NotMissed"),
        (Error::Overflow, "Overflow"),
    ];
    ALL.iter()
        .find(|(e, _)| *e as u32 == code)
        .map_or("other", |(_, n)| n)
}

pub fn out<T, C: core::fmt::Debug>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, InvokeError>>,
) -> Result<T, &'static str> {
    match r {
        Ok(Ok(v)) => Ok(v),
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => Err(name(e.get_code())),
        Err(Err(InvokeError::Contract(c))) => Err(name(c)),
        _ => Err("trap"),
    }
}

pub fn goal_code() -> std::vec::Vec<u8> {
    std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../target/wasm32v1-none/release/sync_goal_vault.wasm"
    ))
    .expect("run `stellar contract build` first")
}

impl G {
    pub fn new(mode_: u32) -> G {
        let mut setup = Setup::new(mode_);
        setup.wasm = cfg!(feature = "asset-wasm");
        let w = World::active(&setup, &crate::asset_world::Terms::new(mode_));
        let at = if setup.wasm {
            w.env.register(goal_code().as_slice(), ())
        } else {
            w.env.register(GoalVault, ())
        };
        G { w, at }
    }

    pub fn c(&self) -> GoalVaultClient<'_> {
        GoalVaultClient::new(&self.w.env, &self.at)
    }

    pub fn addrs(&self, names: &[&str]) -> Vec<Address> {
        let mut v = Vec::new(&self.w.env);
        for n in names {
            v.push_back(self.w.addr(n));
        }
        v
    }

    /// Alice's goal for the three of them, in USDC, paying "payee" within 30 days.
    pub fn terms(&self, target: i128, salt: u8) -> Terms {
        Terms {
            creator: self.w.addr("alice"),
            members: self.addrs(&["alice", "bob", "carol"]),
            token: self.w.usdc.clone(),
            payee: self.w.addr("payee"),
            target,
            deadline: self.w.now() + 30 * DAY,
            note_hash: BytesN::from_array(&self.w.env, &[3; 32]),
            salt: BytesN::from_array(&self.w.env, &[salt; 32]),
        }
    }

    pub fn create(&self, t: &Terms) -> Result<BytesN<32>, &'static str> {
        out(self.c().try_create(t))
    }

    /// A goal of 100 units.
    pub fn open(&self) -> BytesN<32> {
        self.create(&self.terms(100 * UNIT, 1)).unwrap()
    }

    pub fn give(&self, who: &str, id: &BytesN<32>, amount: i128) -> Result<(), &'static str> {
        out(self.c().try_give(&self.w.addr(who), id, &amount))
    }
    pub fn take(&self, who: &str, id: &BytesN<32>, amount: i128) -> Result<(), &'static str> {
        out(self.c().try_take_back(&self.w.addr(who), id, &amount))
    }
    pub fn pay(&self, id: &BytesN<32>) -> Result<(), &'static str> {
        out(self.c().try_pay(id))
    }
    pub fn send_back(&self, id: &BytesN<32>, who: &str) -> Result<(), &'static str> {
        out(self.c().try_send_back(id, &self.w.addr(who)))
    }
    pub fn cancel(&self, id: &BytesN<32>) -> Result<(), &'static str> {
        out(self.c().try_cancel(id))
    }
    pub fn given(&self, id: &BytesN<32>, who: &str) -> i128 {
        self.c().given(id, &self.w.addr(who))
    }
    pub fn raised(&self, id: &BytesN<32>) -> i128 {
        self.c().goal(id).unwrap().raised
    }
    pub fn usdc(&self, who: &str) -> i128 {
        self.w.balance(USDC, &self.w.addr(who))
    }
    pub fn held(&self) -> i128 {
        self.w.balance(USDC, &self.at)
    }

    /// Redeems `shares` of `who` from the group vault into the goal.
    pub fn from_vault(
        &self,
        who: &str,
        id: &BytesN<32>,
        amount: i128,
        shares: i128,
        min: (i128, i128),
    ) -> Result<(), &'static str> {
        match self.c().try_give_from_vault(
            &self.w.addr(who),
            id,
            &amount,
            &self.w.vault,
            &shares,
            &min.0,
            &min.1,
            &self.w.key(),
        ) {
            Ok(Ok(())) => Ok(()),
            // The vault's and the tokens' refusals share numbers with nothing of ours.
            Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => {
                Err(match name(e.get_code()) {
                    "other" => crate::asset_world::name_of(e.get_code()),
                    n => n,
                })
            }
            Err(Err(InvokeError::Contract(c))) => Err(match name(c) {
                "other" => crate::asset_world::name_of(c),
                n => n,
            }),
            _ => Err("trap"),
        }
    }
}
