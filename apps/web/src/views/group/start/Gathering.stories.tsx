import type { Meta, StoryObj } from "@storybook/react-vite";
import { page, view } from "../../../../.storybook/frames.tsx";
import { Gathering } from "./Gathering.tsx";
import { at, groupPage, notStarted, ravi, ada, stored, world } from "./stories.data.ts";

const fresh = { asset: notStarted };
const meta = {
  title: "Groups/Getting started/Gathering",
  component: Gathering,
  parameters: {
    ...view(world(fresh, { local: stored("MIXED"), hash: at("vault") }), 760),
    docs: { description: { component: "A group that is not set up yet, as it stands on its tabs." } },
  },
  decorators: [page("vault")],
  render: groupPage("vault"),
} satisfies Meta;

export default meta;
type Story = StoryObj;

export const TheMaker: Story = {};
export const AnotherMember: Story = {
  parameters: { world: world({ ...fresh, holds: "MIXED", members: [{ ...ravi, role: "CREATOR" }, { ...ada, role: "MEMBER" }] }, { hash: at("vault") }) },
};
export const XlmOnly: Story = { parameters: { world: world(fresh, { local: stored("XLM_ONLY"), hash: at("vault") }) } };
export const Decisions: Story = { render: groupPage("mandate"), parameters: { world: world(fresh, { local: stored("MIXED"), hash: at("mandate") }) } };
export const Strategies: Story = { render: groupPage("strategies"), parameters: { world: world(fresh, { local: stored("MIXED"), hash: at("strategies") }) } };
