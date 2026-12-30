/** Refusals of these groups in words a member can act on. The contract's own error name arrives in `field`. */
import { ASSET_REFUSALS } from "@sync-stellar/schemas";
import { ApiFailure } from "./api.ts";

const CONTRACT: Record<string, string> = {
  InsufficientLiquidity: "There is not enough free money for that right now. You can queue the withdrawal instead.",
  MinShares: "You would get fewer shares than the lowest number you accept. Look at the figures again.",
  MinOut: "You would get less than the lowest amount you accept. Lower it, or wait.",
  NothingToPay: "These shares are worth nothing that can be paid at the moment.",
  InsufficientShares: "You do not have that many free shares.",
  Paused: "The group is paused. Nothing new can be added. You can still leave.",
  Expired: "The group's rules have expired. New rules must be signed before money is added. You can still leave.",
  PricedDisabled: "This group does not take one coin at a price. Bring both coins.",
  PricedCap: "The limit for adding one coin at a price is used up for now.",
  PricedTooSmall: "That is below the smallest amount that can be added at a price.",
  Weight: "That would put too much of one coin in the group.",
  Insolvent: "The group has lost what its shares stand for, so nothing can be added.",
  TooManyHolders: "The group already has as many holders as it can.",
  NotMember: "You are not in the group's rules.",
  FirstRulesFounders: "The first rules must list exactly the founders, the people who were in the group when its contracts were set up. Others can be added by new rules once the first are in force.",
  memberIds: "Someone named in these rules is no longer in this group.",
  BadParams: "The group's contract does not take these rules. Check the members, limits, pools and dates.",
  BadFounders: "A group needs between one and sixteen founders, each named once.",
  BadVersion: "Other rules were proposed in the meantime. Look at the rules again.",
  NotVoter: "You have no vote on these rules.",
  NoProposal: "These rules are no longer open.",
  AlreadyApproved: "You have signed these rules already.",
  HashMismatch: "The group's rules changed. Look at them again.",
  DeadlinePassed: "The deadline passed. Nothing moved.",
  MissingApproval: "Not everyone who must sign has signed yet.",
  HolderWait: "A former holder has not signed. These rules can take effect seven days after they were proposed.",
  PayoutTooSoon: "Seven days have not passed yet.",
  HolderQueued: "This person has a withdrawal waiting. It has to end first.",
};

export function assetRefusal(error: unknown): string | null {
  if (!(error instanceof ApiFailure)) return null;
  const is = (r: { code: string; field: string }): boolean => error.code === r.code && error.field === r.field;
  if (is(ASSET_REFUSALS.bothWhileLent)) return "Some of this group's money is lent out, so both coins can't be added together just now. Nothing was sent.";
  if (is(ASSET_REFUSALS.bothUnread)) return "What this group has lent out couldn't be read, so both coins aren't added just now. Nothing was sent. Try again.";
  // The network was tried out before anything was sent and said no.
  if (error.code === "REQUEST_INVALID" && error.field === "SIMULATION_FAILED") return "The network would not take this request, so nothing was sent. Go back and try again.";
  if (is(ASSET_REFUSALS.off)) return "New deposits are switched off for these groups. Leaving still works.";
  if (is(ASSET_REFUSALS.price)) return "No price can be read right now, so nothing that needs a price is done.";
  if (is(ASSET_REFUSALS.wrongAsset)) return "This group does not take that coin.";
  if (is(ASSET_REFUSALS.pricedNotAllowed)) return "This needs a price, and a price is not allowed here: you did not allow it, or this service or this group does not offer it.";
  if (is(ASSET_REFUSALS.priceSources)) return "This group reads prices from somewhere other than expected, so nothing is added or changed. Leaving still works.";
  if (is(ASSET_REFUSALS.poolCode)) return "A lending pool here does not run the expected code, so nothing is added or changed. Leaving still works.";
  if (is(ASSET_REFUSALS.poolUnreviewed)) return "A lending pool in these rules is not one Sync has reviewed. Remove it from the rules to go on. Leaving still works.";
  if (is(ASSET_REFUSALS.codeChanged)) return "The group's contracts are not the expected ones, so this is not offered.";
  if (error.code === "TERMS_MISMATCH" && error.field === "founders") return "The members changed since you looked. Look at the list again before setting up.";
  if (is(ASSET_REFUSALS.otherAgent)) return "These rules name an agent that is not this service's own, so they are not signed or paid into. Leaving still works.";
  if (is(ASSET_REFUSALS.signTooShort)) return "A former member still holds part of the money, so give at least 8 days to sign: without their signature, new rules can take effect only 7 days after they are proposed.";
  if (is(ASSET_REFUSALS.leftOut)) return "Rules that leave you out are open for signing. You can propose others once their deadline has passed.";
  if (is(ASSET_REFUSALS.heldForCoins)) return "This group was made to hold USDC, XLM or both, so it does not get the earlier USDC vault.";
  if (is(ASSET_REFUSALS.alreadySetUp)) return "This group is already being set up, so what it holds cannot change.";
  if (is(ASSET_REFUSALS.makerOnly)) return "Only the person who made this group can start setting it up.";
  if (error.code === ASSET_REFUSALS.otherVault.code && error.field === ASSET_REFUSALS.otherVault.field) return "This group already has the earlier USDC vault, so it cannot also hold these. Start another group.";
  if (error.code === ASSET_REFUSALS.earlierUnknown.code) return "An earlier attempt has no final answer yet. Wait for it before trying again.";
  return error.code === "REQUEST_INVALID" && error.field ? CONTRACT[error.field] ?? null : null;
}
