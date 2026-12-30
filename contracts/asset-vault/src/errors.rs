//! Codes of `docs/ASSET_VAULT.md` 3.7. A contract error enum holds at most 50 cases, so the receiver
//! intent codes are a second enum.

use soroban_sdk::contracterror;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 801,
    BadConfig = 802,
    BadAsset = 803,
    BadAmount = 804,
    DeadlinePassed = 805,
    OpUsed = 806,
    NoMandate = 807,
    Paused = 808,
    Expired = 809,
    HashMismatch = 810,
    NotMember = 811,
    TooManyHolders = 812,
    Unreconciled = 813,
    Insolvent = 814,
    UseSingleDeposit = 815,
    MinShares = 816,
    TransferMismatch = 817,
    PricedDisabled = 818,
    PricedCap = 819,
    Weight = 820,
    PriceMissing = 821,
    PriceStale = 822,
    PriceInvalid = 823,
    PriceDivergence = 824,
    PriceOutOfBounds = 825,
    OracleCodeMismatch = 826,
    InsufficientShares = 827,
    BadLeg = 828,
    MinOut = 829,
    NothingToPay = 830,
    InsufficientLiquidity = 831,
    NoRequest = 832,
    NotOwner = 833,
    NothingToUnwind = 834,
    DeadlineTooFar = 835,
    AgentRevoked = 836,
    UnknownPool = 837,
    PoolCodeMismatch = 838,
    TooManyPools = 839,
    MinEffect = 840,
    LiquidReserve = 841,
    Exposure = 842,
    ExpenseDenied = 843,
    ExpenseCap = 844,
    Overflow = 847,
    BadAction = 848,
    PricedNotAllowed = 849,
    PricedTooSmall = 850,
    HolderUnapproved = 857,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum PayoutError {
    NotFormerHolder = 858,
    HolderApproved = 859,
    PayoutTooSoon = 860,
    HolderQueued = 861,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum IntentError {
    IntentExists = 853,
    NoIntent = 854,
    IntentMismatch = 855,
    IntentUsed = 856,
}
