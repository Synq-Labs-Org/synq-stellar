/** Who the members page shows, in plain figures. */
import type { ChatEvent } from "@sync-stellar/schemas";

/** A person's part of everything in the group. `none`: there is nothing to say yet. `unknown` is never shown as 0. */
export type Part = { kind: "known"; shares: bigint; whole: bigint; text: string } | { kind: "reading" } | { kind: "unknown" } | { kind: "none" };

export type Standing =
  | "member" | "invited"
  /** In the group and not in the rules in force, holding nothing. */
  | "outside"
  /** In the group, not in the rules in force, and still holding a share. */
  | "left-out"
  /** No longer in the group, and still in the rules or holding a share. */
  | "former";

export interface Entry {
  key: string;
  userId: string | null;
  name: string;
  you: boolean;
  standing: Standing;
  part: Part;
  role?: "CREATOR" | "MEMBER";
  address: string | null;
  photo?: number | null;
  /** The direct chat with this person, where they are a contact. */
  chatId?: string | null;
  joined?: string | undefined;
  /** The group knows them by a private address. */
  privatePart?: boolean;
  /** When an invitation ends. */
  until?: string | undefined;
}

export const STANDING_WORDS: Record<Standing, string | null> = {
  member: null, invited: "Invited", outside: "Not in the rules yet", "left-out": "Left out of the rules", former: "Left the group",
};

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"];
const count = (n: number): string => WORDS[n] ?? String(n);

/** The headline and the line under it. Who owns a share is counted only when every part could be read. */
export function headline(entries: readonly Entry[]): { title: string; line: string | null } {
  const here = entries.filter((e) => e.standing !== "invited");
  const known = here.length > 0 && here.every((e) => e.part.kind === "known");
  const owners = here.filter((e) => e.part.kind === "known" && e.part.shares > 0n).length;
  const coming = entries.filter((e) => e.standing === "invited" || e.standing === "outside").length;
  const title = !known ? `${count(here.filter((e) => e.standing !== "former").length)} in the group`
    : owners === 0 ? "Nobody owns a share yet" : `${count(owners)} ${owners === 1 ? "owns" : "own"} it`;
  return { title, line: coming === 0 ? null : coming === 1 ? "One more is on the way." : `${count(coming)} more are on the way.` };
}

export function joinedAt(events: readonly ChatEvent[], userId: string): string | undefined {
  const event = events.find((e) => e.kind === "MEMBER_JOINED" && (e.payload as { userId?: unknown } | null)?.userId === userId);
  return event && new Date(event.occurredAt).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });
}
