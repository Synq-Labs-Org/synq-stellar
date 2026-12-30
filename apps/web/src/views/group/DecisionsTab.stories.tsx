import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { view as world } from "../../../.storybook/frames.tsx";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { GroupView } from "../Group.tsx";
import { DecisionsAsset, DecisionsTab } from "./DecisionsTab.tsx";
import { GroupReadsProvider } from "./reads.tsx";
import { balances, group, GROUP, holders, inForce, names, NOW, PEOPLE, pin, view } from "./decisions-tab/story-data.ts";
import { keep, REF, ruleField, rules, said } from "../../../test/draft-fixtures.ts";

const reads = [ok(/\/balances$/, balances()), ok(/\/terms$/, view(inForce())), ok(/\/holders$/, holders()), ok(/\/withdrawals$/, { withdrawals: [] }), refused(/\/split-draft$/, "CAPABILITY_UNAVAILABLE")];
const meta = {
  title: "Decisions/Coin group",
  component: DecisionsAsset,
  subcomponents: { DecisionsTab },
  args: { groupId: GROUP, group: group(), name: "Lisbon trip fund", people: PEOPLE, me: PEOPLE[0]!.userId, names, onSetUp: fn() },
  decorators: [(Story) => <GroupReadsProvider groupId={GROUP}><Story /></GroupReadsProvider>],
  beforeEach: pin,
  parameters: { ...world({ replies: reads, now: NOW }, 900), docs: { description: { component: "The Decisions page of a group that holds coins." } } },
} satisfies Meta<typeof DecisionsAsset>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(/./)] } } };
export const NotReadable: Story = { parameters: { world: { replies: [refused(/./, "READ_UNAVAILABLE")] } } };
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
  render: () => <GroupView groupId={GROUP} tab="mandate" me={PEOPLE[0]!.userId} onAccessLost={() => {}} open={() => () => {}} />,
};
export const WholeTabPhone: Story = { ...WholeTab, globals: { viewport: { value: "mobile1" } } };
/** A card's link where rules already wait for signatures: said, and no form opened. */
export const CardNotOpened: Story = {
  parameters: {
    world: {
      hash: `#/g/${GROUP}/mandate?draft=${REF}`, now: NOW,
      replies: [
        ok(/\/assistant\/drafts\//, rules(GROUP, inForce().hash, [ruleField(keep(3000), [said("keep 30% in cash")])], [keep(3000)])),
        ok(/\/terms$/, view(inForce(), { ...inForce(), hash: "55".repeat(32), approvalDeadline: new Date(NOW + 86_400_000).toISOString() })),
        ...reads,
      ],
    },
  },
};
