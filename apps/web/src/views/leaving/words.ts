/**
 * What the leave, remove and erase screens say. The five "still open" lines, the four refusals, the warnings about the
 * rules and the lines the others see are the server's own, in lib/leaving.ts.
 */
import type { RemoveMemberResponse } from "@sync-stellar/schemas";

export const ERASE_TITLE = "Erase this message?";
export const ERASE_WHAT = "It becomes “Message removed”, with its time.";
export const ERASE_READ = "People who read or copied it still have it";
/** Only in a group where Sync's AI is on. A direct chat is never read by it. */
export const ERASE_AI_COPY = "If Sync read it, its AI service keeps it up to 30 days, longer if flagged";

export const leaveTitle = (group: string): string => `Leave ${group}?`;
export const MESSAGES_STAY = "Your messages stay. Erase any you want gone first.";
export const NO_MONEY_LEAVE = "Leaving a chat moves no money.";
export const CHECKING = "Checking what is still yours";
export const BLOCKED_TITLE = "You can't leave yet";
export const MONEY_STAYS = "Your money stays yours. Nothing is moved for you.";
export const FIRST_TITLE = "The group can't start without you";
export const FIRST_TICK = "I understand this group will never start";
export const takesOver = (name: string): string => `${name} takes over as the group's maker.`;
export const UNREAD_TITLE = "Can't check right now";
export const UNREAD_LEDGER = "The ledger could not be read. Nobody leaves until it can.";
export const NOTHING_CHANGED = "Nothing has changed.";
export const CHANGED = "Something changed since you opened this. Read it again.";

export const UNKNOWN_TITLE = "We don't know yet";
export const UNKNOWN_LEAVE = "The server did not say whether you left. Look again before doing anything else.";
export const UNKNOWN_REMOVE = "The server did not say whether they were removed. Look again before doing anything else.";
export const UNKNOWN_ERASE = "The server did not say whether the message was erased. Look again before doing anything else.";
export const ELSEWHERE = "This is already being done in another tab.";
export const OFFLINE = "You are offline. Nothing can be done until the connection is back.";

export const leftTitle = (group: string): string => `You left ${group}`;
export const LEFT_LINE = "No money moved.";
export const REMOVED_TITLE = "You're not in this group any more";
export const REMOVED_LINE = "Its chat is gone from your list. No money moved.";

export const removeTitle = (name: string): string => `Remove ${name}?`;
export const removeWhat = (name: string): string => `${name} can no longer read or write here. Their messages stay.`;
export const NO_MONEY_REMOVE = "No money moves.";
export const refusedTitle = (name: string): string => `${name} can't be removed`;
export const WHAT_TO_DO: Record<RemoveMemberResponse["why"][number], string> = {
  ONLY_MAKER: "Ask them to do it.",
  NOT_IN_RULES: "Ask one of them.",
  NAMED_IN_RULES: "Agree new rules without them first.",
  HOLDS_SOMETHING: "Only they can take it out.",
};
export const REFUSED_SAFE = "Nothing changed. No money moves.";
export const removed = (name: string): string => `${name} was removed. No money moved.`;
export const alreadyGone = (name: string): string => `${name} is no longer in the group.`;
