import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import { LONG_NAME, lost, never, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { REMOVAL_REFUSED } from "../../lib/leaving.ts";
import { explain } from "../../lib/messages.ts";
import * as made from "./made-up.ts";
import { RemoveMember } from "./RemoveMember.tsx";

const removal = (why: string[]) => ok(/\/members\//, { removed: why.length === 0, why });
const world = (...replies: Parameters<typeof view>[0]["replies"] & object) => ({ replies: [...replies, made.members] });

const meta = {
  title: "Leaving/Remove member",
  component: RemoveMember,
  args: { groupId: made.GROUP, userId: made.RAVI, name: "Ravi", chatId: "example", onRemoved: fn(), onClose: fn() },
  parameters: { ...view(world(removal([]))), docs: { description: { component: "The question first; a refusal, with each reason, after." } } },
} satisfies Meta<typeof RemoveMember>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const press: Play = async ({ userEvent }) => { await userEvent.click(await screen.findByRole("button", { name: /^Remove / })); };
/** The state each story is named for must be on screen, not only asked for. */
const shows = (text: string | RegExp): Play => async (context) => { await press(context); await expect(await screen.findByText(text)).toBeVisible(); };
const refusedFor = (why: keyof typeof REMOVAL_REFUSED): Story => ({
  parameters: { world: world(removal([why])) },
  play: async (context) => { await press(context); await expect(await screen.findByText(REMOVAL_REFUSED[why])).toBeVisible(); },
});

export const Question: Story = { play: async () => { await expect(screen.getByRole("button", { name: "Keep" })).toHaveFocus(); } };
export const Removed: Story = { play: async (context) => { await press(context); await waitFor(() => expect(context.args.onRemoved).toHaveBeenCalled()); } };
// A request that never ends keeps its one-at-a-time lock for as long as the page lives, so this story has a group of its own.
export const Sending: Story = { args: { groupId: "still-sending" }, parameters: { world: world(never(/\/members\//)) }, play: shows(/^Removing/) };
export const OnlyTheMaker: Story = refusedFor("ONLY_MAKER");
export const NotNamedInTheRules: Story = refusedFor("NOT_IN_RULES");
export const StillNamed: Story = refusedFor("NAMED_IN_RULES");
export const StillNamedAndHolding: Story = { parameters: { world: world(removal(["NAMED_IN_RULES", "HOLDS_SOMETHING"])) }, play: press };
export const LedgerUnread: Story = { parameters: { world: world(refused(/\/members\//, "READ_UNAVAILABLE", 503)) }, play: shows(explain("READ_UNAVAILABLE")) };
export const AnswerLost: Story = { parameters: { world: world(lost(/\/members\//)) }, play: async (context) => { await press(context); await expect(await screen.findByRole("button", { name: "Look again" })).toBeVisible(); } };
export const AlreadyGone: Story = {
  parameters: { world: { replies: [ok(/\/v1\/groups\/[^/]+$/, { group: { id: made.GROUP, chainGroupId: "ab".repeat(32), name: "Trip", createdBy: made.RAVI }, members: [] })] } },
  play: press,
};
export const Offline: Story = { parameters: { world: { offline: true } } };
export const LongName: Story = { args: { name: LONG_NAME } };
