/**
 * EXAMPLE DATA for the browser preview only: a fuller list of groups and people for looking at the frame, chosen with
 * `?shell` (`?shell=bare` for nothing yet, `?shell=down` for lists that cannot be read). Nobody here is real.
 */
import { GROUP, HASH, OTHER, json, refusal } from "../helpers.ts";

const state = new URLSearchParams(location.search).get("shell");
const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const id = (c: string): string => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`;
const group = (groupId: string, name: string, text?: string, senderName = "", ago = 0) => ({
  id: groupId, chainGroupId: HASH, name, createdBy: id("a"), lastMessage: text ? { text, senderName, at: at(ago) } : null,
});
const groups = [
  group(GROUP, "Lisbon trip fund", "Mei's 500 is in. Ravi, yours is on its way.", "Ada Example", 12),
  group(OTHER, "Studio savings", "Rent is covered", "Noor Example", 100),
  group(id("7"), "Flat 4B bills and everything else we share between the four of us", "Added 40 USDC", "Lee Example", 60 * 24 * 2),
  group(id("8"), "Sunday football"),
];
const chat = (c: string, displayName: string, unread: number, ago: number, text: string) => ({
  chatId: id(c), open: true, unread, lastSeq: "1", lastAt: at(ago), lastMessage: { text, senderName: displayName, at: at(ago) },
  person: { userId: id(c), username: displayName.split(" ")[0]!.toLowerCase(), displayName, photo: null, relation: "CONTACT", requestId: null, chatId: id(c) },
});
const people = {
  contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [],
  chats: [chat("b", "Ravi Example", 0, 150, "You paid 5 USDC"), chat("c", "Mei Example", 2, 3, "Can you add Noor too?"), chat("d", "Noor Example", 0, 60 * 24 * 3, "See you Sunday!")],
  unread: { messages: 2, requests: 1 }, cursor: "1",
};
const down = () => refusal("CAPABILITY_UNAVAILABLE", 503);

export const shellReplies: [RegExp, () => Response | Promise<Response>][] = state === null ? [] : [
  [/\/v1\/groups$/, () => (state === "down" ? down() : json({ groups: state === "bare" ? [] : groups }))],
  [/\/v1\/people$/, () => (state === "down" ? down() : json(state === "bare" ? { ...people, chats: [], unread: { messages: 0, requests: 0 } } : people))],
];
