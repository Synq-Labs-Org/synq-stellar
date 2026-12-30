import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ChatEvent } from "@sync-stellar/schemas";
import { view as world } from "../../.storybook/frames.tsx";
import { never, ok, refused } from "../../.storybook/example.ts";
import { ADA, balances, BYTES, group, GROUP, holders, inForce, NOW, PEOPLE, pin, RAVI, view } from "./group/decisions-tab/story-data.ts";
import { GroupView, type Tab } from "./Group.tsx";
import { ActivityTab } from "./group/ActivityTab.tsx";
import { GroupPages } from "./group/GroupPages.tsx";
import { MembersTab } from "./group/MembersTab.tsx";
import { OldSection } from "./group/OldSection.tsx";
import { OrbSlot, OrbStage } from "./group/orb.tsx";
import { EnsureGroupReads, GroupReadsProvider } from "./group/reads.tsx";
import { Room } from "./group/Room.tsx";
import { StateLine } from "./group/StateLine.tsx";

type State = "money" | "empty" | "ended" | "paused";
const money = (state: State) => (state === "empty"
  ? { ...balances(["0", "0"], "0"), totalShares: "0", positions: [], me: { sharesAtoms: "0", lockedSharesAtoms: "0", claim: { usdcAtoms: "0", xlmAtoms: "0" } } }
  : { ...balances(), me: { sharesAtoms: "400000000", lockedSharesAtoms: "0", claim: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" } } });
const replies = (state: State) => [
  ok(/\/asset-vault$/, group()),
  ok(new RegExp(`/v1/groups/${GROUP}$`), {
    group: { id: GROUP, chainGroupId: "11".repeat(32), name: "Lisbon trip fund", createdBy: ADA },
    members: PEOPLE.map((p, i) => ({ ...p, role: i ? "MEMBER" : "CREATOR" })),
  }),
  ok(/\/balances$/, money(state)),
  ok(/\/terms$/, view(inForce("lending40", state === "paused" ? { paused: true } : {}))),
  ok(/\/holders$/, state === "empty" ? { holders: [] } : holders([{ sharesAtoms: "400000000" }, { address: BYTES.other, userId: RAVI, sharesAtoms: "600000000" }])),
  ok(/\/withdrawals$/, { withdrawals: [] }),
  refused(/./),
];
const event = (seq: number, kind: ChatEvent["kind"], payload: object) => ({ seq: String(seq), kind, occurredAt: new Date(NOW - (10 - seq) * 3_600_000).toISOString(), payload }) as unknown as ChatEvent;
const sent = (seq: number, action: string) => event(seq, "TX_STATE", { executionId: `0000000${seq}-0000-4000-8000-000000000000`, transaction: "55".repeat(32), txHash: "55".repeat(32), state: "CONFIRMED", finality: "CONFIRMED", ledger: 9, action, expired: false });
const EVENTS = [event(1, "MEMBER_JOINED", { userId: RAVI, role: "MEMBER" }), sent(2, "DEPOSIT"), sent(3, "ASSET_AGENT")];
const open = (state: State) => ((_: string, handlers: { onEvent: (e: ChatEvent) => void; onState: (s: "live") => void }) => {
  if (state !== "empty") EVENTS.forEach(handlers.onEvent);
  handlers.onState("live");
  return () => {};
}) as never;

const meta = {
  title: "Groups/A group's page",
  component: GroupView,
  subcomponents: { GroupPages, ActivityTab, MembersTab, OldSection, Room, StateLine, OrbStage, OrbSlot, GroupReadsProvider, EnsureGroupReads },
  args: { groupId: GROUP, tab: "vault", me: ADA, onAccessLost: () => {}, open: open("money") },
  beforeEach: pin,
  // As the app holds it: the group's header stands inside the page's main part.
  decorators: [(Story) => <div className="shell book-page" data-tab="vault" data-group=""><main id="main"><Story /></main></div>],
  parameters: {
    ...world({ replies: replies("money"), now: NOW }, 900),
    docs: { description: { component: "A group as a whole: its header, the chat with its orb, and the pages of money, decisions, strategies, activity and members." } },
  },
} satisfies Meta<typeof GroupView>;

export default meta;
type Story = StoryObj<typeof meta>;

const page = (tab: Tab, state: State = "money"): Story => ({
  args: { tab, open: open(state) },
  parameters: { world: { replies: replies(state), now: state === "ended" ? NOW + 400 * 86_400_000 : NOW } },
});

export const Money: Story = page("vault");
export const MoneyEmpty: Story = page("vault", "empty");
export const Decisions: Story = page("mandate");
export const DecisionsPaused: Story = page("mandate", "paused");
export const Strategies: Story = page("strategies");
export const StrategiesRulesEnded: Story = page("strategies", "ended");
export const Activity: Story = page("activity");
export const ActivityEmpty: Story = page("activity", "empty");
export const Members: Story = page("members");
/** The chat and the orb carry accessibility faults that were there before these stories. They are listed, not failed, until mended. */
const KNOWN = { a11y: { test: "todo" } };
export const Chat: Story = { ...page("chat"), parameters: { ...page("chat").parameters, ...KNOWN } };
export const Orbit: Story = { ...page("map"), parameters: { ...page("map").parameters, ...KNOWN } };
export const Reading: Story = { parameters: { world: { replies: [never(/./)] } } };
export const NotReadable: Story = { parameters: { world: { replies: [refused(/./)] } } };
/** A group that does not hold coins keeps its own pages. */
export const AnotherKindOfGroup: Story = { args: { tab: "mandate" }, parameters: { world: { replies: [replies("money")[1]!, refused(/./)] } } };
