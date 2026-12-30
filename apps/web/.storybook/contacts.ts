/** What the contacts screens are handed: actions that only record, and the server's answers to them. */
import { fn } from "storybook/test";
import type { Actions } from "../src/views/contacts/actions.ts";
import type { SkyContact } from "../src/views/contacts/Sky.tsx";
import { ago, ok, uuid } from "./example.ts";
import { longPerson, mei, noor, person, ravi } from "./people.ts";
import type { Reply } from "./world.ts";

const ACTIONS = ["add", "accept", "decline", "blockRequest", "cancel", "join", "declineGroup", "remove", "block", "unblock", "invite"] as const;
/** Fresh for each story, so that a call from one is not counted in the next. */
export const quietActions = (): Actions =>
  Object.fromEntries(ACTIONS.map((name) => [name, fn(async () => {}).mockName(name)])) as unknown as Actions;

export const skyContact = (contact: typeof mei, unread = 0, lastAt: string | null = null): SkyContact => ({ ...contact, unread, lastAt });
export const skyContacts: SkyContact[] = [skyContact(mei, 2, ago(3)), skyContact(ravi, 0, ago(150)), skyContact(noor)];
export const sixteenContacts: SkyContact[] = [
  ...skyContacts, skyContact(longPerson),
  ...Array.from({ length: 12 }, (_, i) => skyContact({ ...mei, userId: uuid(i.toString(16)), username: `friend_${i + 1}`, displayName: `Friend ${i + 1}`, chatId: null })),
];

/** The contacts page's own calls: each action answers as the server does. */
export const contactReplies: Reply[] = [
  ok(/\/v1\/people\/find$/, { person: person(uuid("d"), "asha", "Asha Example") }),
  ok(/\/v1\/me\/invite-link$/, { link: null }),
  ok(/\/v1\/groups$/, { groups: [] }),
];
