import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { ADA, EVERYTHING, GROUP, never, ok, refused } from "../../../.storybook/example.ts";
import { page } from "../../../.storybook/frames.tsx";
import { ACTIVE, coinGroup, coinReplies, groupMembers, HOLDERS, holdersOf, invitedPeople, version } from "../../../.storybook/group-people.ts";
import { GroupReadsProvider } from "../group/reads.tsx";
import { CoinMembers } from "./CoinMembers.tsx";

const names = (id: string): string => groupMembers.find((m) => m.userId === id)?.displayName ?? "Former member";
const world = (over: Parameters<typeof coinReplies>[0] = {}) => ({ replies: [...coinReplies(over), refused(EVERYTHING)] });

const meta = {
  title: "Groups/Members/CoinMembers",
  component: CoinMembers,
  args: { groupId: GROUP, group: coinGroup, me: ADA, members: groupMembers, names, events: [], isCreator: true, people: invitedPeople },
  argTypes: { group: { control: false }, members: { control: false }, events: { control: false }, people: { control: false } },
  parameters: { world: world(), docs: { description: { component: "Who is in a group that holds coins, what part each holds, and changing who its rules list. Every change is signed in the approval sheet." } } },
  decorators: [(Story) => <GroupReadsProvider groupId={GROUP}><Story /></GroupReadsProvider>, page("groups")],
} satisfies Meta<typeof CoinMembers>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = (name: RegExp) => async ({ canvas, canvasElement, userEvent }: Parameters<NonNullable<Story["play"]>>[0]) => {
  await userEvent.click(await canvas.findByRole("button", { name }));
  return within(canvasElement.ownerDocument.body);
};

export const Running: Story = {
  play: async ({ canvas }) => { await expect(await canvas.findByRole("heading", { name: /Four own it/ })).toBeVisible(); },
};
export const AskingToRemove: Story = {
  play: async (context) => {
    const body = await open(/Ravi.*30%/)(context);
    await context.userEvent.click(body.getByRole("button", { name: "Remove from the rules" }));
    await expect(body.getByText((_, e) => e?.tagName === "P" && /Everyone signs, Ravi Example too/.test(e.textContent ?? ""))).toBeVisible();
  },
};
export const NotInTheRulesYet: Story = { play: async (context) => { const body = await open(/Lee/)(context); await expect(body.getByRole("button", { name: "Add to the rules" })).toBeVisible(); } };
export const NewRulesWaiting: Story = {
  parameters: { world: world({ proposal: version(groupMembers.slice(0, 3).map((m) => [m.userId, m.smartAccount]), false) }) },
  play: async (context) => { const body = await open(/Noor/)(context); await expect(body.getByText(/New rules without them/)).toBeVisible(); },
};
export const SomebodyLeftAndStillHoldsAShare: Story = {
  args: { members: groupMembers.slice(0, 3) },
  parameters: { world: world({ holders: holdersOf([[ADA, groupMembers[0]!.smartAccount, "400"], [groupMembers[3]!.userId, groupMembers[3]!.smartAccount, "100"]]).map((h, i) => (i ? { ...h, member: false, approved: false, payableAt: "2020-01-01T00:00:00.000Z" } : h)) }) },
};
export const NothingThere: Story = { parameters: { world: world({ holders: [], total: "0" }) } };
export const BeforeTheFirstRules: Story = { parameters: { world: world({ active: null }) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const SharesDoNotAddUp: Story = { parameters: { world: { replies: [ok(/\/holders$/, { holders: HOLDERS }), ...coinReplies({ total: "10", active: ACTIVE }).filter((_, i) => i !== 1), refused(EVERYTHING)] } } };
