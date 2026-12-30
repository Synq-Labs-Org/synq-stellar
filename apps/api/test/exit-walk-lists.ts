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
  // Money in a goal: found from the group or from the home page, and taken back with submitSignature.
  goals: "exit", goal: "exit", goalsHeld: "exit", takeBackFromGoal: "exit",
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

/**
 * Waking data that a step needs before it can go through. No walk meets archived data, so these are walked in
 * wake.test.ts and scripts/live/safety-walk.ts, and held here to what the web app names and what the server counts: a
 * member on their way out must not lose them to the ordinary count.
 */
export const WAKE_WALK: Walk = { wakeQuote: "exit", wakeWallet: "exit", submitWakeWallet: "exit", wakePayment: "exit", submitWakePayment: "exit" };

/**
 * A euro group's way out has one step more: the euros that reached the member's own account go on from there. Walked in
 * euro-exit-walk.test.ts, on a server with none of its optional parts.
 */
export const EURO_WALK: Walk = { createAccountSend: "exit", accountSend: "exit", submitAccountSend: "exit" };
