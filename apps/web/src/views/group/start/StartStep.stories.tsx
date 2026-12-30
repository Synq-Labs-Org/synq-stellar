import type { Meta, StoryObj } from "@storybook/react-vite";
import { page, view } from "../../../../.storybook/frames.tsx";
import { StartStep } from "./StartStep.tsx";
import { at, groupPage, notStarted, proposal, RAVI, stored, withPins, world } from "./stories.data.ts";

const fresh = { asset: notStarted };
const meta = {
  title: "Groups/Getting started/Step above a tab",
  component: StartStep,
  parameters: {
    ...view(world(fresh, { local: stored("MIXED"), hash: at("members") }), 760),
    docs: { description: { component: "The step and the one thing to do, above Members and Activity." } },
  },
  beforeEach: withPins,
  decorators: [page("vault")],
  render: groupPage("members"),
} satisfies Meta;

export default meta;
type Story = StoryObj;

export const NotSetUpOnMembers: Story = {};
export const NotSetUpOnActivity: Story = { render: groupPage("activity"), parameters: { world: world(fresh, { local: stored("MIXED"), hash: at("activity") }) } };
export const GroupOfTheEarlierKind: Story = { parameters: { world: world(fresh, { hash: at("members") }) } };
export const WaitingForSignatures: Story = { parameters: { world: world({ proposal: proposal([RAVI]) }, { hash: at("members") }) } };
