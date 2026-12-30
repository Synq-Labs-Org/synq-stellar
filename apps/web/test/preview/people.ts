/**
 * EXAMPLE DATA for the browser preview only: usernames, people, direct chats and invite links, chosen with `?people=`
 * (empty, loading, error, many, nousername, closed, linked, gone, long, 500) and by what is typed. Nobody here is real.
 */
import { GROUP, json, refusal } from "../helpers.ts";

const state = new URLSearchParams(location.search).get("people");
const signedOut = location.search.includes("signin");
const id = (c: string): string => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`;
const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const person = (c: string, username: string, displayName: string, relation = "NONE", over: object = {}) =>
  ({ userId: id(c), username, displayName, photo: null, relation, requestId: null, chatId: null, ...over });
const chat = id("9");

const asha = person("d", "asha", "Asha Example", "INCOMING", { requestId: id("5") });
const long = person("e", "a_very_long_name_20c", "Bartholomew Maximilian Example-Featherstonehaugh the Third", "INCOMING", { requestId: id("6") });
const mei = person("c", "mei", "Mei Example", "CONTACT", { chatId: chat });
const ravi = person("b", "ravi", "Ravi Example", "CONTACT", { chatId: id("8") });
const noor = person("1", "noor", "Noor Example", "CONTACT", { chatId: id("7") });
const bo = person("f", "bo_x", "Bo Example", "BLOCKED");
const lee = person("2", "lee", "Lee Example", "REQUESTED", { requestId: id("4") });

const full = {
  contacts: state === "long" ? [{ ...long, relation: "CONTACT", requestId: null, chatId: chat }, ravi, noor] : [mei, ravi, noor],
  incoming: [{ requestId: id("5"), person: asha, createdAt: at(12) }, { requestId: id("6"), person: long, createdAt: at(1500) }],
  outgoing: [{ requestId: id("4"), person: lee, createdAt: at(300) }],
  invitations: [{ invitationId: id("3"), groupId: GROUP, groupName: "Lisbon trip fund", person: mei, createdAt: at(30), expiresAt: at(-6 * 24 * 60) }],
  sentInvitations: [{ invitationId: id("0"), groupId: GROUP, groupName: "Lisbon trip fund", person: noor, createdAt: at(60), expiresAt: at(-6 * 24 * 60) }],
  blocked: [bo],
  chats: [{ chatId: chat, person: state === "long" ? { ...long, relation: "CONTACT", chatId: chat } : mei, open: state !== "closed", unread: 2, lastSeq: "4", lastAt: at(3) }],
  unread: { messages: 2, requests: 3 }, cursor: "4",
};
const empty = { contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0" };

const never = () => new Promise<Response>(() => {});
const said = (senderId: string, seq: string, text: string, ago: number) => ({ id: `${seq.padStart(8, "0")}-1111-4111-8111-111111111111`, chatId: chat, seq, senderId, text, sentAt: at(ago) });
const me = () => ({ userId: id("a"), username: state === "nousername" ? null : "ada", displayName: "Ada Example", photo: null });
const found: Record<string, object> = {
  asha, mei, lee, bo_x: bo, newperson: person("3", "newperson", "New Example"), ada: person("a", "ada", "Ada Example", "SELF"), a_very_long_name_20c: long,
};
const link = { expiresAt: at(-6 * 1440), used: 3, maxUses: 20 };

const read = (body: unknown): Response | Promise<Response> =>
  state === "loading" ? never() : state === "error" ? refusal("INTERNAL", 500) : state === "many" ? refusal("RATE_LIMITED", 429) : json(body);
const last = (): string => decodeURIComponent((window as unknown as { asked: string }).asked.split("/").at(-1)!);

export const peopleReplies: [RegExp, () => Response | Promise<Response>][] = [
  ...(signedOut ? [] : [[/auth\/session$/, () => json({ user: { id: id("a"), displayName: "Ada Example", username: me().username }, expiresAt: at(-600) })] as [RegExp, () => Response]]),
  [/\/v1\/usernames\//, () => {
    const name = last();
    return name === "slow" ? never() : name === "offline" ? refusal("RATE_LIMITED", 429)
      : json({ status: name === "rahul" ? "TAKEN" : name === "admin" ? "RESERVED" : "AVAILABLE" });
  }],
  [/\/v1\/me$/, () => json(me())],
  [/\/v1\/me\/photo$/, () => json({ ...me(), photo: null })],
  [/\/v1\/me\/invite-link$/, () => (state === "linked" ? json({ ...link, token: "k".repeat(43), link }) : read({ link: null }))],
  [/\/v1\/invite-links\//, () => (state === "gone" ? refusal("RESOURCE_NOT_FOUND", 404) : read({ person: person("d", "asha", "Asha Example") }))],
  [/\/v1\/people\/find$/, () => {
    const name = new URLSearchParams((window as unknown as { asked: string }).asked.split("?")[1]).get("username")!;
    return name === "toomany" ? refusal("RATE_LIMITED", 429) : found[name] ? json({ person: found[name] }) : refusal("RESOURCE_NOT_FOUND", 404);
  }],
  [/\/v1\/people$/, () => read(state === "empty" ? empty : full)],
  [/\/v1\/people\/events$/, () => new Response(new ReadableStream({ start: () => {} }))],
  [/\/v1\/people\/requests$/, () => json({ person: { ...person("3", "newperson", "New Example", "REQUESTED") } })],
  [/\/v1\/people\/requests\/[^/]+\/accept$/, () => json({ chatId: chat })],
  [/\/v1\/people\//, () => json({ ok: true })],
  [/\/v1\/chats\/[^/]+\/read$/, () => json({ ok: true })],
  [/\/v1\/chats\/[^/]+\/messages$/, () => read({ open: state !== "closed", cursor: "4", messages: state === "empty" ? [] : state === "500" ? Array.from({ length: 499 }, (_, i) =>
    said(i % 3 ? mei.userId : id("a"), String(i + 1), `Message number ${i + 1}`, 500 - i)) : state === "long" ? [
    said(long.userId, "1", "https://example.org/a/very/long/path/that/has/no/place/to/break/at/all/abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz", 30),
    said(id("a"), "2", "Donaudampfschifffahrtsgesellschaftskapitänsmützenhalterbefestigungsschraubendreherausgabestelle", 20),
    said(long.userId, "3", "First line\nsecond line\n\nfourth line", 3)] : [
    said(mei.userId, "1", "Are we still on for Lisbon in June?", 1600), said(id("a"), "2", "Yes. I put my share in the group yesterday.", 1580),
    said(mei.userId, "3", "Great, I will send mine tonight.", 5), said(mei.userId, "4", "Can you add Noor to the group too?", 3)] })],
];
