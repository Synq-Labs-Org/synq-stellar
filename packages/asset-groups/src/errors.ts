/** The contracts' error numbers (docs/ASSET_VAULT.md 3.7, 7.1), so that a refusal says which rule refused. */
import { Refusal } from "@sync-stellar/domain";

const NAMES: Readonly<Record<number, string>> = {
  801: "NotInitialized", 802: "BadConfig", 803: "BadAsset", 804: "BadAmount", 805: "DeadlinePassed", 806: "OpUsed", 807: "NoMandate",
  808: "Paused", 809: "Expired", 810: "HashMismatch", 811: "NotMember", 812: "TooManyHolders", 813: "Unreconciled", 814: "Insolvent",
  815: "UseSingleDeposit", 816: "MinShares", 817: "TransferMismatch", 818: "PricedDisabled", 819: "PricedCap", 820: "Weight",
  821: "PriceMissing", 822: "PriceStale", 823: "PriceInvalid", 824: "PriceDivergence", 825: "PriceOutOfBounds", 826: "OracleCodeMismatch",
  827: "InsufficientShares", 828: "BadLeg", 829: "MinOut", 830: "NothingToPay", 831: "InsufficientLiquidity", 832: "NoRequest",
  833: "NotOwner", 834: "NothingToUnwind", 835: "DeadlineTooFar", 836: "AgentRevoked", 837: "UnknownPool", 838: "PoolCodeMismatch",
  839: "TooManyPools", 840: "MinEffect", 841: "LiquidReserve", 842: "Exposure", 843: "ExpenseDenied", 844: "ExpenseCap", 847: "Overflow",
  848: "BadAction", 849: "PricedNotAllowed", 850: "PricedTooSmall", 853: "IntentExists", 854: "NoIntent", 855: "IntentMismatch",
  856: "IntentUsed", 857: "HolderUnapproved", 858: "NotFormerHolder", 859: "HolderApproved", 860: "PayoutTooSoon", 861: "HolderQueued",
  901: "BadFounders", 902: "NotMember", 903: "BadVersion", 904: "BadBinding", 905: "BadParams", 906: "NoProposal", 907: "HashMismatch",
  908: "DeadlinePassed", 909: "NotVoter", 910: "AlreadyApproved", 911: "MissingApproval", 912: "NoActive", 913: "Overflow",
  914: "HolderWait",
};

export const PRICE_ERRORS: ReadonlySet<string> = new Set([
  "PriceMissing", "PriceStale", "PriceInvalid", "PriceDivergence", "PriceOutOfBounds", "OracleCodeMismatch",
]);

/** The contract's error name in a refusal's diagnostic text, or null. */
export function contractError(error: unknown): string | null {
  if (!(error instanceof Refusal)) return null;
  const found = /Error\(Contract, #(\d+)\)/.exec(String(error.detail.error ?? ""));
  if (!found) return null;
  return NAMES[Number(found[1])] ?? null;
}
