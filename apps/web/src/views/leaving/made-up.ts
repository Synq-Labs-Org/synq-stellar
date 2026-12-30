/** The made-up world of these stories. Nobody and nothing here is real. */
import { chatEvent } from "../../../test/helpers.ts";
import { GROUP, ok, RAVI } from "../../../.storybook/example.ts";
import type { Reply } from "../../../.storybook/world.ts";

export { GROUP, RAVI };
export const free = { open: [], rulesNameYou: null };
export const everything = { open: ["SHARES", "WITHDRAWAL", "DEPOSIT", "PAYMENT", "SIGNATURE"], rulesNameYou: null };
export const check = (answer: object): Reply => ok(/\/leave$/, answer);
export const members = ok(/\/v1\/groups\/[^/]+$/, {
  group: { id: GROUP, chainGroupId: "ab".repeat(32), name: "Lisbon trip fund", createdBy: RAVI },
  members: [{ userId: RAVI, displayName: "Ravi Example", role: "MEMBER", smartAccount: null }],
});
export const event = chatEvent("7", "MESSAGE", { text: "The hostel code is 4471, don’t share it." });
export const unread = ok(/\/messages$/, { events: [event], cursor: "7" });
export const assistant = (on: boolean, allowed = true): Reply => ok(/\/assistant$/, {
  available: true, reason: null, sentence: null, me: { on: true, switch: "UNSET" },
  group: { allowed, on, consented: on, consentedOlder: false, newLines: [] }, notice: { version: 2, lines: ["Example"] }, ownNotice: { version: 1, lines: ["Example"] },
});
