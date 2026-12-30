import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { ADA, GROUP, LONG_GROUP, LONG_NAME, MEI, never, ok, lost, RAVI, refused, SIXTEEN } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import type { Reply, World } from "../../../.storybook/world.ts";
import { WhoSees } from "./WhoSees.tsx";

const member = (userId: string, displayName: string) => ({ userId, displayName, role: userId === ADA ? "CREATOR" : "MEMBER", smartAccount: null });
const groupOf = (members: readonly object[], name = "Lisbon trip fund") =>
  ({ group: { id: GROUP, chainGroupId: "ab".repeat(32), name, createdBy: ADA, holds: null }, members });
const THREE = [member(ADA, "Ada"), member(RAVI, "Ravi"), member(MEI, "Mei")];
const ai = (over: object = {}) => ({
  available: true, reason: null, sentence: null, me: { on: true, switch: "ON" },
  group: { allowed: true, on: true, consented: true, consentedOlder: false, newLines: [], ...over },
  notice: { version: 3, lines: ["x"] }, ownNotice: { version: 2, lines: ["x"] },
});
const CAPABILITIES = /\/v1\/capabilities$/;
const STATUS = /\/assistant$/;
const THE_GROUP = new RegExp(`/v1/groups/${GROUP}$`);
const on = ok(CAPABILITIES, { capabilities: [{ capability: "assistant", status: "ENABLED" }] });
const world = (...first: Reply[]): World => ({ replies: [...first, on, ok(STATUS, ai()), ok(THE_GROUP, groupOf(THREE))] });

const meta = {
  title: "Privacy/WhoSees",
  component: WhoSees,
  args: { about: { kind: "group", groupId: GROUP, me: ADA, unset: false } },
  parameters: { world: world(), docs: { story: { inline: false, iframeHeight: 700 }, description: { component:
    "Who can see a payment, a group, a chat or a question, in four lines. It only reads, so it can be opened over a half-filled payment." } } },
  decorators: [width(520)],
} satisfies Meta<typeof WhoSees>;

export default meta;
type Story = StoryObj<typeof meta>;
type About = ComponentProps<typeof WhoSees>["about"];

/** Opens the card and waits for every one of `words`. */
const shows = (about: About, words: readonly string[], replies?: World): Story => ({
  args: { about },
  ...(replies ? { parameters: { world: replies } } : {}),
  play: async () => {
    await userEvent.click(within(document.body).getByRole("button", { name: "Who can see this" }));
    const dialog = await screen.findByRole("dialog", { name: "Who can see this" });
    for (const text of words) await waitFor(() => expect(dialog).toHaveTextContent(text));
  },
});

export const Default: Story = {};
export const Compact: Story = { args: { compact: true } };
export const ClosesWithEscape: Story = {
  name: "Closes with Escape and gives the keyboard back",
  play: async ({ canvas }) => {
    const button = canvas.getByRole("button", { name: "Who can see this" });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await expect(screen.queryByRole("dialog")).toBeNull();
    await expect(button).toHaveFocus();
  },
};

const paying = { kind: "payment", to: { type: "PERSON", name: "Ravi" }, amount: "25 USDC", wallet: false } as const;
export const BeforePaying: Story = shows({ ...paying, stage: "before" }, ["Sending 25 USDC to Ravi", "Nothing is on the ledger yet", "follow your other money"]);
export const PaymentNotFinished: Story = shows({ ...paying, stage: "unsure" }, ["An attempt may already show"]);
export const Paid: Story = shows({ ...paying, stage: "paid", link: true }, ["Can look up", "that site your internet address"]);
export const PaymentFailed: Story = shows({ ...paying, stage: "ended" }, ["If an attempt reached the network"]);
export const PlainAddress: Story = shows({ ...paying, to: { type: "ADDRESS" }, stage: "before" }, ["That address", "Whoever holds it"]);
export const Invoice: Story = shows({ ...paying, to: { type: "BUSINESS", name: "Corner Cafe" }, stage: "before" }, ["invoice link"]);
export const FromALinkedWallet: Story = shows({ ...paying, wallet: true, stage: "before" }, ["your wallet's address"]);
export const PutIntoAGroup: Story = shows({ kind: "deposit", groupId: GROUP, amount: "25 USDC", stage: "before", wallet: true },
  ["Putting 25 USDC into Lisbon trip fund", "Ravi and Mei", "ties it to your Sync address"], world(ok(/\/v1\/me$/, { userId: ADA, username: "ada", displayName: "Ada", photo: null })));

const group = { kind: "group", groupId: GROUP, me: ADA, unset: false } as const;
export const Group: Story = shows(group, ["Ravi and Mei", "New members can read the old chat too", "words of members who said yes"]);
export const GroupNotSetUp: Story = shows({ ...group, unset: true }, ["Once it is set up"]);
export const GroupReading: Story = shows(group, ["…"], { replies: [never(CAPABILITIES), never(THE_GROUP)] });
export const GroupNotRead: Story = shows(group, ["The other members", "Not known if it is on"], { replies: [refused(CAPABILITIES, "INTERNAL", 500), refused(THE_GROUP, "INTERNAL", 500)] });
export const GroupOffline: Story = shows(group, ["The other members", "Not known"], { offline: true, replies: [lost(CAPABILITIES), lost(THE_GROUP)] });
export const GroupOfSixteen: Story = shows({ ...group, me: SIXTEEN[0]!.userId }, ["and 13 others"],
  world(ok(THE_GROUP, groupOf(SIXTEEN.map((m) => member(m.userId, m.displayName)), LONG_GROUP))));
export const GroupOfOne: Story = shows(group, ["Nobody else yet"], world(ok(THE_GROUP, groupOf([THREE[0]!]))));
export const SyncOffInTheGroup: Story = shows(group, ["Off in this group"], world(ok(STATUS, ai({ on: false }))));
export const SyncOffOnTheServer: Story = shows(group, ["Off on this server"], world(ok(CAPABILITIES, { capabilities: [] })));
export const NotSaidYes: Story = shows(group, ["Not yours: you haven't"], world(ok(STATUS, ai({ consented: false }))));

export const Joining: Story = shows({ kind: "join", name: "Lisbon trip fund" }, ["Before you join", "you get theirs", "read the earlier chat"]);
export const Contact: Story = shows({ kind: "contact", name: "Ravi", open: true }, ["Does not read this chat", "Removing Ravi"]);
export const ContactClosed: Story = shows({ kind: "contact", name: LONG_NAME, open: false }, ["no longer contacts"]);
export const AskOnlyMe: Story = shows({ kind: "ask", groupId: GROUP, me: ADA, only: true }, ["Asking Sync, only you", "Ask in the group and they see it"]);
export const AskTheGroup: Story = shows({ kind: "ask", groupId: GROUP, me: ADA, only: false }, ["Your question and the answer", "New members can read it too"]);
export const FromAnotherChain: Story = shows({ kind: "cross", into: "you" }, ["Anyone can link that wallet to your Sync address"]);
