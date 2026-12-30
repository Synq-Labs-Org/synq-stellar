import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import { LONG_GROUP, LONG_NAME, lost, never, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import type { Asked } from "../../../.storybook/world.ts";
import { LeaveGroup } from "./LeaveGroup.tsx";
import * as made from "./made-up.ts";

/** Nothing of theirs is in any goal of the group. */
const noGoals = ok(/\/goals$/, { goals: [], creating: false });

const meta = {
  title: "Leaving/Leave group",
  component: LeaveGroup,
  args: { groupId: made.GROUP, name: "Lisbon trip fund", heir: null, onClose: fn() },
  parameters: { ...view({ replies: [made.check(made.free), noGoals] }), docs: { description: { component: "Asks the server what leaving would meet, then asks the person. It moves no money." } } },
} satisfies Meta<typeof LeaveGroup>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const press: Play = async ({ userEvent }) => {
  const button = await screen.findByRole("button", { name: "Leave group" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
};

export const Checking: Story = { parameters: { world: { replies: [never(/\/leave$/)] } } };
export const FreeToLeave: Story = { play: async () => { await waitFor(() => expect(screen.getByRole("button", { name: "Stay" })).toHaveFocus()); } };
export const StillOpen: Story = { parameters: { world: { replies: [made.check(made.everything), noGoals] } } };
export const RulesNameYou: Story = { parameters: { world: { replies: [made.check({ open: [], rulesNameYou: "IN_FORCE" }), noGoals] } } };
export const FirstSetUp: Story = {
  parameters: { world: { replies: [made.check({ open: [], rulesNameYou: "FIRST" }), noGoals] } },
  play: async () => { await expect(await screen.findByRole("button", { name: "Leave group" })).toBeDisabled(); },
};
const first = { world: { replies: [made.check({ open: [], rulesNameYou: "FIRST" }), noGoals] } };
const box = () => screen.findByRole("checkbox", { name: "I understand this group will never start" });
export const FirstSetUpTicked: Story = {
  parameters: first,
  play: async ({ userEvent }) => { await userEvent.click(await box()); await expect(await box()).toBeChecked(); },
};
export const FirstSetUpTickFocused: Story = {
  parameters: first,
  play: async ({ userEvent }) => {
    await box();
    // From the safe button, back by the keyboard alone, so that the box shows its focus ring.
    await waitFor(() => expect(screen.getByRole("button", { name: "Stay" })).toHaveFocus());
    await userEvent.tab({ shift: true });
    await expect(await box()).toHaveFocus();
  },
};
export const FirstSetUpSending: Story = {
  args: { groupId: "still-sending-first" },
  parameters: { world: { replies: [[/\/leave$/, (asked: Asked) => (asked.method === "GET" ? new Response(JSON.stringify({ open: [], rulesNameYou: "FIRST" })) : new Promise<Response>(() => {}))], noGoals] } },
  play: async (context) => {
    await context.userEvent.click(await box());
    await press(context);
    await expect(await box()).toBeDisabled();
  },
};
export const MakerLeaves: Story = { args: { heir: "Ravi" } };
export const LedgerUnread: Story = { parameters: { world: { replies: [refused(/\/leave$/, "READ_UNAVAILABLE", 503)] } } };
export const Unreachable: Story = { parameters: { world: { replies: [lost(/\/leave$/)] } } };
// A request that never ends keeps its one-at-a-time lock for as long as the page lives, so this story has a group of its own.
export const Sending: Story = {
  args: { groupId: "still-sending" },
  parameters: { world: { replies: [[/\/leave$/, (asked: Asked) => (asked.method === "GET" ? new Response(JSON.stringify(made.free)) : new Promise<Response>(() => {}))], noGoals] } },
  play: async (context) => { await press(context); await expect(await screen.findByText("Leaving…")).toBeVisible(); },
};
export const AnswerLost: Story = {
  parameters: { world: { replies: [[/\/leave$/, (asked: Asked) => (asked.method === "GET" ? new Response(JSON.stringify(made.free)) : Promise.reject(new TypeError("Failed to fetch")))], noGoals] } },
  play: async (context) => {
    await press(context);
    await expect(await screen.findByRole("button", { name: "Look again" })).toBeVisible();
  },
};
export const Offline: Story = { parameters: { world: { offline: true, replies: [made.check(made.free), noGoals] } } };
export const LongNames: Story = { args: { name: LONG_GROUP, heir: LONG_NAME } };
