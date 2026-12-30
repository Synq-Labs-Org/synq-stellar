/**
 * Every word of the exit check. It reports a rehearsal of leaving: nothing was signed or sent, and it says nothing
 * about later. It never calls anything safe or promised.
 */
import type { ExitReason, ExitUnchecked } from "@sync-stellar/schemas";

/** Said for one person, on their place, in their row and aloud. */
export const WORD = {
  could: "Could leave", cant: "Couldn’t", unknown: "Not checked", old: "Old", empty: "Nothing in", checking: "Checking",
} as const;

export const TITLE = {
  everyone: "Everyone could leave", you: "You couldn’t leave", unknown: "Not checked", never: "Not checked yet",
  old: "Not checked lately", empty: "Nothing to take out", checking: "Checking", reading: "Exit check …", offline: "Offline",
} as const;

export const LINE = {
  never: "Try everyone’s way out.", empty: "No money in the group yet.", since: "Money came in after the last check.", checking: "Trying each way out.",
  offline: "Reconnect to check.", unread: "The check couldn’t be read.", some: "Some weren’t checked.",
  notStarted: "It couldn’t be started. Try again in a moment.", noAnswer: "No answer came back. It may have started.",
  onlyThey: "Only they can see why.",
} as const;

export const ACT = {
  now: "Check now", again: "Check again", addMoney: "Add money", takeOut: "Take out", see: "See it", ways: "Other ways out",
  back: "Back", everyone: "Everyone",
} as const;

export const TRUTH = "Each tried alone. Nothing was sent. Tomorrow may differ.";
export const TRUTH_RUNNING = "A rehearsal. Nothing is sent.";
export const NOT_TRIED = "Not tried: signing with your passkey.";
export const ENDS_SOON = "Something this needs on the network expires soon.";
export const SOMEONE_LEFT = "Someone who left";

/** The head of a person's sheet. */
export const personTitle = (name: string, me: boolean, kind: keyof typeof WORD): string => {
  if (me) return { could: "You could leave", cant: TITLE.you, unknown: TITLE.unknown, old: TITLE.old, empty: TITLE.empty, checking: TITLE.checking }[kind];
  return { could: `${name} could leave`, cant: couldNot(name), unknown: `${name}: not checked`, old: `${name}: not checked lately`, empty: `${name} has nothing in`, checking: TITLE.checking }[kind];
};
export const NOTHING_OF_YOURS = "You have no money in the group.";
export const TRYING_YOURS = "Trying your way out.";
export const PEOPLE_LABEL = "Who could leave";
export const moreLabel = (count: number, words: string): string => `Everyone: ${count} more here, ${words}`;
export const PILL = "Exit check:";

export const couldNot = (name: string): string => `${name} couldn’t leave`;
export const severalCouldNot = (count: number): string => `${count} people couldn’t leave`;
export const onlySees = (name: string, what: "why" | "amounts"): string => `Only ${name} can see ${what === "why" ? "why" : "the amounts"}.`;
export const notCheckedYet = (name: string): string => `${name} wasn’t checked.`;
export const message = (name: string): string => `Message ${name}`;
export const againIn = (minutes: number): string => `Again in ${minutes} min`;
export const andMore = (count: number): string => `and ${count} more`;
export const takeOutNow = (amounts: string): string => `You could take out ${amounts} now`;
export const notInQueue = (amounts: string): string => `Not waiting in the queue: ${amounts}.`;
export const NOT_KNOWN = "Not known";

export function ago(from: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - from) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} days ago`;
}
export const checked = (when: string): string => `Checked ${when}`;
export const lastCheck = (when: string): string => `Last check: ${when}.`;

/** In the order the first of several is said. */
export const REASON: Record<ExitReason, string> = {
  NO_PASSKEY_RULE: "Your passkey isn’t set up on the network.",
  WITHDRAWAL_QUEUED: "A withdrawal of yours is still waiting.",
  POOL_CANNOT_PAY: "A lending pool can’t pay your part now.",
  FEE_OVER_CEILING: "The network fee is more than Sync pays.",
  PAYER_UNAVAILABLE: "Sync can’t pay network fees right now.",
  ENTRY_ARCHIVED: "Part of the vault has to be restored first.",
  WRONG_CODE: "This vault isn’t running the expected code.",
  WORTH_NOTHING: "Your share is too small to pay anything.",
};

export const WHY: Record<ExitUnchecked, string> = {
  NOT_YET: "Not in the last check.",
  NODE_UNAVAILABLE: "The network didn’t answer.",
  TIMED_OUT: "The network didn’t answer in time.",
  CHANGED_WHILE_READING: "The money moved while it was read.",
  CALL_LIMIT: "The check ran out before it got there.",
  UNKNOWN_ANSWER: "The answer couldn’t be read.",
  ACCOUNT_ARCHIVED: "Your account has to be restored on the network first.",
  FEE_NEAR_CEILING: "The fee is too close to Sync’s limit to say.",
};

/** For a missing passkey: there is nothing the app can do, and it says so. */
export const NO_PASSKEY_FIX = "Adding one needs a passkey that already works on your account, and none of yours does.";

/**
 * "Other ways out": only what is true today for a vault of coins. The network does not care who pays, but the app has no
 * screen for it: docs/EXITS.md has the script.
 */
export const WAYS_TITLE = "Other ways out";
const ANY_PAYER = "The network lets any funded account pay the fee. Your passkey still has to sign.";
const NO_SCREEN = "Sync has no screen for that yet. A script in Sync’s code can do it, with your passkey and an account of yours paying.";
export const WAYS: Partial<Record<ExitReason, readonly string[]>> = {
  FEE_OVER_CEILING: ["In Take out, “When the cash is free” asks in a smaller step. It wasn’t tried here.", ANY_PAYER, NO_SCREEN],
  PAYER_UNAVAILABLE: ["Try later. Once Sync can pay fees again, Take out can be used.", ANY_PAYER, NO_SCREEN],
  ENTRY_ARCHIVED: ["It has to be restored on the network. Any funded account can do that.", "Sync has no button for it yet."],
  WRONG_CODE: ["Sync doesn’t recognise this vault’s code, so it can’t offer another way.", "Don’t sign anything for it that you can’t read."],
};
