import type { Meta, StoryObj } from "@storybook/react-vite";
import { view as world } from "../../../.storybook/frames.tsx";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { balances, BYTES, group, GROUP, holders, pin } from "../group/decisions-tab/story-data.ts";
import { HeldGroups, HeldPage } from "./Held.tsx";

const held = (checked = true) => ok(/\/v1\/asset-groups\/held$/, { groups: [{ groupId: GROUP, name: "Lisbon trip fund", checked }] });
const replies = [
  held(),
  ok(/\/asset-vault$/, group()),
  ok(/\/balances$/, balances()),
  ok(/\/holders$/, holders()),
  ok(/\/withdrawals$/, { withdrawals: [] }),
  ok(/\/v1\/account$/, { smartAccount: BYTES.me, passkeys: [], deployment: null }),
  refused(/./),
];

const meta = {
  title: "Groups/Money in a group you left",
  component: HeldPage,
  subcomponents: { HeldGroups },
  args: { groupId: GROUP },
  beforeEach: pin,
  parameters: { ...world({ replies }, 800), docs: { description: { component: "For someone who has left a group chat and still holds shares: their share, and taking it out." } } },
} satisfies Meta<typeof HeldPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const YourShare: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(/./)] } } };
export const NotReadable: Story = { parameters: { world: { replies: [refused(/./)] } } };
export const NothingLeft: Story = { parameters: { world: { replies: [refused(/./, "GROUP_NOT_FOUND", 404)] } } };
export const OnTheHomePage: Story = { render: () => <HeldGroups /> };
export const OnTheHomePageNotChecked: Story = { parameters: { world: { replies: [held(false), refused(/./)] } }, render: () => <HeldGroups /> };
