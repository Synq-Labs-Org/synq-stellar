import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { view as world } from "../../../.storybook/frames.tsx";
import { ok, refused } from "../../../.storybook/example.ts";
import { Rules } from "./Rules.tsx";
import { ADA, BYTES, group, GROUP, holders, inForce, LONG_NAME, names, NOW, PEOPLE, pausing, pin, RAVI, terms, view } from "../group/decisions-tab/story-data.ts";
import { draftFrom } from "../../lib/asset-groups-rules.ts";
import { forgetTypedRules, TYPED_CLEARED } from "../../lib/draft-typed.ts";
import "../group/decisions-tab.css";

const meta = {
  title: "Decisions/Page",
  component: Rules,
  args: { where: { groupId: GROUP, group: group(), member: BYTES.me }, people: PEOPLE, terms: view(), termsError: null, holders: holders(), names, now: NOW, onChanged: fn() },
  beforeEach: pin,
  parameters: {
    ...world({ replies: pausing(), now: NOW }, 900),
    docs: { description: { component: "Whether the group needs a yes, what it agreed, and the ways to stop things." } },
  },
} satisfies Meta<typeof Rules>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NothingNeedsYou: Story = {};
export const Waiting: Story = { args: { terms: view(inForce(), terms("lending30", [BYTES.other])) } };
export const Reading: Story = { args: { terms: null, holders: null } };
export const NotReadable: Story = { args: { terms: null, holders: null, termsError: new Error("x") } };
export const NoRulesYet: Story = { args: { terms: view(null) } };
export const Paused: Story = { args: { terms: view(inForce("lending40", { paused: true })) } };
export const AgentStopped: Story = { args: { terms: view(inForce("lending40", { agentRevoked: true })) } };
export const BothStopped: Story = { args: { terms: view(inForce("lending40", { paused: true, agentRevoked: true })) } };
export const RulesEnded: Story = { args: { now: NOW + 400 * 86_400_000 } };
export const LeftOutOfTheRules: Story = { args: { terms: view(inForce("lending40", { members: [{ address: BYTES.other, userId: RAVI, approved: true }] })) } };
export const FormerHolder: Story = { args: { holders: holders([{ address: BYTES.third, userId: null, member: false, approved: false, payableAt: new Date(NOW - 1000).toISOString() }]) } };
export const PricesNotTheExpectedOnes: Story = { args: { terms: view(inForce(), null, { vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: false } }) } };
export const BytesCannotBeRead: Story = { args: { terms: view(inForce("lending40", { paramsXdr: "0000000300000001" })) } };
export const LongNames: Story = { args: { names: (id) => (id === ADA ? LONG_NAME : names(id)), people: PEOPLE.map((p) => ({ ...p, displayName: LONG_NAME })) } };
export const StopOpen: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: "Stop" })); } };
const LINK = `#/g/${GROUP}/mandate?option=22222222-2222-4222-8222-222222222222.k_bcdfghjk_b`;
/** A link with a place no card has: said in one sentence, and nothing is opened. */
export const OptionLinkToNothing: Story = {
  parameters: { world: { replies: pausing(), now: NOW, hash: `${LINK}.99` } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("This link does not point to an option, so nothing was filled in.")).toBeVisible();
  },
};
export const OptionPressRefused: Story = {
  parameters: { world: { now: NOW, hash: `${LINK}.3`, replies: [ok(/\/options\//, { ok: false, reason: "SPENT", sentence: "That option can no longer be used." }), ...pausing()] } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("That option can no longer be used.")).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "What we agreed" })).toBeVisible();
  },
};
/** What a reload finds of a form that was typed into, against the rules named. */
const typedAgainst = (rules: string) => () => {
  pin();
  const draft = draftFrom(inForce(), NOW);
  draft.coins.USDC.keep = "25";
  sessionStorage.setItem(`sync.rules-typed:${BYTES.me}:${GROUP}`, JSON.stringify({ rules, at: new Date(NOW).toISOString(), draft }));
  return forgetTypedRules;
};
export const TypedFormKept: Story = {
  beforeEach: typedAgainst(view().active!.hash),
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Cancel" })).toBeVisible(); },
};
export const TypedFormClearedRulesChanged: Story = {
  beforeEach: typedAgainst("9".repeat(64)),
  play: async ({ canvas }) => { await expect(await canvas.findByText(TYPED_CLEARED)).toBeVisible(); },
};
export const ProposalRefused: Story = {
  args: { terms: view(null) },
  parameters: { world: { replies: [refused(/\/terms$/, "REQUEST_INVALID", 400)] } },
  play: async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: "Propose the first rules" })); },
};
