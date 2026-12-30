/**
 * The calls on a member's way out, as the two walks make them: exit-walk.test.ts from a group with the earlier vault,
 * asset-exit-walk.test.ts from a group that holds USDC, XLM or both. `exit`: the exit counts, per account. `ordinary`:
 * the count per address everything else uses. Each walk fails on a call its list does not name and on a listed call it
 * does not make.
 */
import type { RouteName } from "../../../packages/schemas/src/index.ts";

export type Count = "exit" | "ordinary";
export type Walk = Partial<Record<RouteName, Count>>;
/** What sending does: the sponsor pools it may draw on and the account that pays. null: nothing is sent. */
export type Sends = { readonly pools: readonly string[]; readonly pays: "main" | "exit" } | null;

export const EXIT: Sends = { pools: ["exit", "exit-shared"], pays: "exit" };
export const SAFETY: Sends = { pools: ["safety", "safety-shared"], pays: "main" };

/** In the order a member meets them. None of them is stopped by the floor under the sponsor's balance. */
export const WALK: Walk = {
  authChallenge: "ordinary", authVerify: "ordinary",
  authSession: "exit", listGroups: "exit", getGroup: "exit", account: "exit", passkeys: "exit",
  addRecovery: "exit", passkeyChallenge: "exit", passkeyVerify: "exit", rotatePasskey: "exit", submitAccountSignature: "exit",
  execution: "exit", vault: "exit", redemptions: "exit", redeem: "exit", submitSignature: "exit",
  redemptionUnwind: "exit", consentOperation: "exit", redemptionCancel: "exit", repayDebt: "exit",
  funding: "exit", fundingCancellation: "exit", strategies: "exit", inKind: "exit", redeemInKind: "exit", acknowledgeEarlier: "exit",
  listMandates: "exit", pause: "exit", revokeAgent: "exit",
};

export const ASSET_WALK: Walk = {
  authChallenge: "ordinary", authVerify: "ordinary",
  authSession: "exit", listGroups: "exit", getGroup: "exit", account: "exit", passkeys: "exit",
  addRecovery: "exit", passkeyChallenge: "exit", passkeyVerify: "exit", rotatePasskey: "exit", submitAccountSignature: "exit",
  execution: "exit", submitSignature: "exit",
  assetGroup: "exit", assetTerms: "exit", assetBalances: "exit", assetHolders: "exit", assetPoolFacts: "exit", assetExitPreview: "exit",
  assetWithdrawals: "exit", assetWithdraw: "exit", assetUnwind: "exit", assetCancel: "exit", assetPayOut: "exit",
  assetHeld: "exit", assetExit: "exit", assetPause: "exit", assetRevokeAgent: "exit",
};

/**
 * What a private member's way out, and bringing lent money home, goes through: their group calls, then their one-time
 * address paying back into the pool and closing. Walked in private-member.integration.test.ts and
 * private.integration.test.ts, not here, so these are held to what the web app names and what the server counts.
 */
export const PRIVATE_WALK: Walk = {
  preparePrivateCall: "exit", relayPrivateCall: "exit",
  privateAddressCallPrepare: "exit", privateAddressCall: "exit", privateAddressClosePrepare: "exit", privateAddressClose: "exit",
};
