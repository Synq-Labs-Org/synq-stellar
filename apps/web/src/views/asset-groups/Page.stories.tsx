import type { Meta, StoryObj } from "@storybook/react-vite";
import { view as world } from "../../../.storybook/frames.tsx";
import { ok, refused } from "../../../.storybook/example.ts";
import { balances, BYTES, group, GROUP, holders, inForce, ADA, names, NOW, PEOPLE, pin, view } from "../group/decisions-tab/story-data.ts";
import { AssetGroupPage } from "./Page.tsx";

const replies = [
  ok(/\/balances$/, { ...balances(), me: { sharesAtoms: "400000000", lockedSharesAtoms: "0", claim: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" } } }),
  ok(/\/terms$/, view(inForce())),
  ok(/\/holders$/, holders()),
  ok(/\/withdrawals$/, { withdrawals: [] }),
  refused(/./),
];

const meta = {
  title: "Groups/A coin group's money or rules",
  component: AssetGroupPage,
  args: { part: "money", groupId: GROUP, group: group(), name: "Lisbon trip fund", people: PEOPLE, me: ADA, names, onSetUp: () => {} },
  beforeEach: pin,
  parameters: { ...world({ replies, now: NOW }, 900), docs: { description: { component: "Which of a coin group's pages an address asks for. The pages themselves belong to the tabs." } } },
} satisfies Meta<typeof AssetGroupPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Money: Story = {};
export const AddingMoney: Story = { args: { part: "add" } };
export const Rules: Story = { args: { part: "rules" } };
export const NotReadable: Story = { parameters: { world: { replies: [refused(/./)] } } };
export const SetUpNotFinished: Story = { args: { group: group({ status: "PENDING", founders: [BYTES.me] }) } };
