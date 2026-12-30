import type { Meta, StoryObj } from "@storybook/react-vite";
import { ADA, contract, GROUP, never, ok, refused, SIXTEEN, EVERYTHING } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { peopleLive } from "../../.storybook/people.ts";
import { Members } from "./Members.tsx";

const SHARES = /\/shares$/;
const two = [
  { userId: ADA, displayName: "Ada Example", role: "CREATOR" as const, smartAccount: contract("A") },
  { userId: SIXTEEN[1]!.userId, displayName: "Ravi Example", role: "MEMBER" as const, smartAccount: null },
];
const shares = (members: readonly { userId: string }[], total: string | null = String(members.length * 100)) => ({ replies: [
  ok(SHARES, { groupId: GROUP, evidence: "LOCAL_UNIT", totalShares: total, members: members.map((m) => ({ userId: m.userId, shares: "100" })) }),
  refused(EVERYTHING),
] });

const meta = {
  title: "Groups/Members",
  component: Members,
  args: { groupId: GROUP, members: two, isCreator: false, people: peopleLive(), me: ADA },
  argTypes: { members: { control: false }, people: { control: false }, events: { control: false } },
  parameters: { world: shares(two), docs: { description: { component: "Who is in a group of the earlier kind, or one not set up yet, with each one's part of the vault. A part that cannot be read says so and is never zero." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Members>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AsCreator: Story = { args: { isCreator: true } };
export const Sixteen: Story = { args: { members: SIXTEEN }, parameters: { world: shares(SIXTEEN) } };
export const SharesNotKnown: Story = { parameters: { world: shares(two, null) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const NotSetUpYet: Story = { args: { money: "none", isCreator: true } };
export const GroupNotRead: Story = { args: { money: "unread" } };
