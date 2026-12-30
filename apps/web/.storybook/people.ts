/** Made-up people, and the live lists as `usePeople` gives them, for parts that are handed them rather than reading. */
import type { Contact, People, Person, Profile } from "@sync-stellar/schemas";
import { fn } from "storybook/test";
import type { Resource } from "../src/lib/hooks.ts";
import type { PeopleLive } from "../src/lib/usePeople.ts";
import { ADA, ago, ahead, GROUP, LONG_NAME, MEI, NOOR, RAVI, uuid } from "./example.ts";

export const person = (userId: string, username: string | null, displayName: string, over: Partial<Person> = {}): Person =>
  ({ userId, username, displayName, photo: null, relation: "NONE", requestId: null, chatId: null, ...over });
export const contactOf = (userId: string, username: string | null, displayName: string, over: Partial<Contact> = {}): Contact =>
  ({ ...person(userId, username, displayName, { relation: "CONTACT", chatId: uuid("9") }), since: "2026-03-02T10:00:00.000Z", sharedGroups: [], ...over });

export const me: Profile = { userId: ADA, username: "ada", displayName: "Ada Example", photo: null };
export const ravi = contactOf(RAVI, "ravi", "Ravi Example", { chatId: uuid("8"), sharedGroups: [{ id: GROUP, name: "Lisbon trip fund" }] });
export const mei = contactOf(MEI, "mei", "Mei Example");
export const noor = contactOf(NOOR, null, "Noor Example", { chatId: uuid("7") });
export const longPerson = contactOf(uuid("e"), "a_very_long_name_20c", LONG_NAME, { chatId: uuid("6") });

export const emptyPeople: People = {
  contacts: [], incoming: [], outgoing: [], invitations: [], sentInvitations: [], blocked: [], chats: [], unread: { messages: 0, requests: 0 }, cursor: "0",
};
export const somePeople: People = {
  ...emptyPeople,
  contacts: [mei, ravi, noor],
  incoming: [{ requestId: uuid("5"), person: person(uuid("d"), "asha", "Asha Example", { relation: "INCOMING", requestId: uuid("5") }), createdAt: ago(12) }],
  outgoing: [{ requestId: uuid("4"), person: person(uuid("2"), "lee", "Lee Example", { relation: "REQUESTED", requestId: uuid("4") }), createdAt: ago(300) }],
  invitations: [{ invitationId: uuid("3"), groupId: GROUP, groupName: "Lisbon trip fund", person: mei, createdAt: ago(30), expiresAt: ahead(6 * 1440) }],
  blocked: [person(uuid("f"), "bo_x", "Bo Example", { relation: "BLOCKED" })],
  chats: [
    { chatId: uuid("9"), person: mei, open: true, unread: 2, lastSeq: "4", lastAt: ago(3), lastMessage: { text: "Can you add Noor too?", senderName: "Mei Example", at: ago(3) } },
    { chatId: uuid("8"), person: ravi, open: true, unread: 0, lastSeq: "1", lastAt: ago(150), lastMessage: { text: "You paid 5 USDC", senderName: "Ravi Example", at: ago(150) } },
  ],
  unread: { messages: 2, requests: 1 },
  cursor: "4",
};

export const resource = <T>(data: T | null, over: Partial<Resource<T>> = {}): Resource<T> =>
  ({ data, error: null, loading: false, reload: fn().mockName("reload"), set: fn().mockName("set"), ...over });
export const peopleLive = (data: People | null = somePeople, over: Partial<PeopleLive> = {}): PeopleLive =>
  ({ ...resource(data), stream: "live", listen: () => () => {}, ...over });
