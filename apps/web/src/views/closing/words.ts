/** What the closing screens say. */
import type { CloseItem, CloseLeftover } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";

export const TITLE = "Close my account";
export const LEAD = "Ends every way into your profile. It cannot be undone.";
export const REFUSED_LAST = "Last time nothing was closed: something was still open.";
export const UNKNOWN_STATUS = "Not known whether your account is set to close.";

export const EMPTY_TITLE = "First, empty it";
export const BEFORE_TITLE = "Before you close";
export const CHECKING = "Checking what is still yours";
export const UNREAD = "What you hold could not be read, so nothing can be closed now.";
export const NEVER_BLOCKS = "Closing never blocks taking money out.";
export const OFFLINE = "You are offline.";
export const CHANGED = "Something changed. Read it again.";
export const UNKNOWN_ASK = "We could not tell whether it was asked for. Look again before doing anything else.";
export const NOT_APPROVED = "Not approved. Nothing was changed.";
export const TOO_NEW = "A passkey that works and was added at least 3 days ago has to approve this.";
export const NO_WAY = "There is no way to confirm it is you, so the account cannot be closed.";

export const FACTS = [
  "Your wallet stays on the Stellar network. We do not delete it and cannot.",
  "The passkey that signs for it works on this site. After your account is closed you cannot sign for that wallet here.",
  "Anything sent to it afterwards may be out of reach for good. Tell people who pay you.",
  "Your past payments stay public on the ledger.",
  "Messages other people have already read, copied or saved cannot be taken back.",
  "Payment and security records are kept, because other people's records need them.",
  "Your username is never given to anybody else.",
  "Only XLM and USDC are checked. Move anything else out first.",
  "Afterwards you can delete the Sync passkey in your device's password settings.",
] as const;

export const ERASE = "Erase my messages";
export const KEEP = "Leave them";
export const LEFT_TICK = "Leave this behind for good.";
export const UNDERSTOOD = "I understand. It closes in 7 days.";

export const day = (iso: string): string => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
export const closesOn = (iso: string): string => `Closes on ${day(iso)}`;
export const WAITING = "Cancel any time before then.";
export const WILL_ERASE = "Your messages will be erased.";
export const WILL_KEEP = "Your messages stay.";
export const KEPT = "Your account stays open.";
export const UNKNOWN_KEEP = "We could not tell whether it was cancelled. Press Keep my account again.";

export const leftoverText = (l: CloseLeftover): string => `${grouped(l.amountAtoms)} ${l.asset} stays behind`;

export const stoppingText = (g: { name: string; full: boolean }): string => (g.full
  ? `The goal ${g.name} is full and was not paid. If it pays after you close, you cannot reach that money here.`
  : `The goal ${g.name} pays you. It will stop taking money when your account closes.`);

export interface Row { text: string; link: { href: string; label: string } | null }

/** One line for one thing in the way, and where to deal with it. */
export function rowOf(item: CloseItem, all: readonly CloseItem[]): Row {
  const name = item.name ?? "A group";
  switch (item.what) {
    case "MONEY":
      return { text: `${grouped(item.amountAtoms ?? "0")} ${item.asset} in your wallet`, link: { href: "#/wallet/send", label: "Send" } };
    case "GROUP":
      return { text: `You are in ${name}`, link: { href: `#/g/${item.id}/members`, label: "Open" } };
    case "GROUP_MONEY": {
      // Still in it, the group's own page; left long ago, the page for what a leaver still has there.
      const inside = all.some((other) => other.what === "GROUP" && other.id === item.id);
      return { text: `${name} still holds money of yours`, link: { href: inside ? `#/g/${item.id}/vault` : `#/held/${item.id}`, label: "Open" } };
    }
    case "GOAL_MONEY":
      return { text: `${grouped(item.amountAtoms ?? "0")} ${item.asset} of yours is in the goal ${name}`, link: { href: `#/goal/${item.id}`, label: "Take back" } };
    case "GOAL_PAYS_YOU":
      return {
        text: `The goal ${name} is full and pays you ${grouped(item.amountAtoms ?? "0")} ${item.asset}. It is paid soon. If not, its givers can take it back after ${day(item.until!)}`,
        link: { href: `#/goal/${item.id}`, label: "Open" },
      };
    case "MOVING":
      return { text: "Money of yours is still on its way", link: { href: "#/wallet", label: "See it" } };
    case "REQUEST":
      return { text: "A payment request is still open", link: { href: "#/wallet", label: "See it" } };
    case "INVOICE":
      return { text: `${name} has an invoice open`, link: { href: `#/business/${item.id}`, label: "See it" } };
    case "BUSINESS":
      return { text: `Others are in ${name}. Make one of them an owner first`, link: { href: `#/business/${item.id}`, label: "Open" } };
  }
}
