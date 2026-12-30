import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { view as world } from "../../../.storybook/frames.tsx";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { GroupView } from "../Group.tsx";
import { GroupReadsProvider } from "./reads.tsx";
import { StrategiesAsset, StrategiesTab } from "./StrategiesTab.tsx";
import { balances, group, GROUP, holders, inForce, names, NOW, PEOPLE, pin, view } from "./decisions-tab/story-data.ts";

const reads = [ok(/\/balances$/, balances()), ok(/\/terms$/, view(inForce())), ok(/\/holders$/, holders()), ok(/\/withdrawals$/, { withdrawals: [] })];
const meta = {
  title: "Strategies/Coin group",
  component: StrategiesAsset,
  subcomponents: { StrategiesTab },
  args: { groupId: GROUP, group: group(), name: "Lisbon trip fund", people: PEOPLE, me: PEOPLE[0]!.userId, names, onSetUp: fn() },
  decorators: [(Story) => <GroupReadsProvider groupId={GROUP}><Story /></GroupReadsProvider>],
  beforeEach: pin,
  parameters: { ...world({ replies: reads, now: NOW }, 800), docs: { description: { component: "What the group's money is doing." } } },
} satisfies Meta<typeof StrategiesAsset>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(/./)] } } };
export const NotReadable: Story = { parameters: { world: { replies: [refused(/./, "READ_UNAVAILABLE")] } } };
export const Stopped: Story = {
  parameters: { world: { replies: [ok(/\/balances$/, balances()), ok(/\/terms$/, view(inForce("lending40", { agentRevoked: true }))), ok(/\/holders$/, holders()), ok(/\/withdrawals$/, { withdrawals: [] })] } },
};
export const WholeTab: Story = {
  parameters: {
    world: {
      replies: [
        ok(/\/asset-vault$/, group()),
        ok(new RegExp(`/v1/groups/${GROUP}$`), {
          group: { id: GROUP, chainGroupId: "11".repeat(32), name: "Lisbon trip fund", createdBy: PEOPLE[0]!.userId },
          members: PEOPLE.map((p, i) => ({ ...p, role: i ? "MEMBER" : "CREATOR" })),
        }),
        ...reads, refused(/./),
      ],
    },
  },
  render: () => <GroupView groupId={GROUP} tab="strategies" me={PEOPLE[0]!.userId} onAccessLost={() => {}} open={() => () => {}} />,
};
