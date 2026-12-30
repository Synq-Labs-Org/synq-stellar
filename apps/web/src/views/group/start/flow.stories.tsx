import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { view } from "../../../../.storybook/frames.tsx";
import { Mark, Overlay, StartOrb, Title } from "./flow.tsx";
import { GROUP } from "./stories.data.ts";
import "./start.css";

const meta = {
  title: "Groups/Getting started/Frame of a step",
  component: Overlay,
  subcomponents: { Title, StartOrb, Mark },
  args: { label: "Is everyone here?", onClose: fn(), onBack: fn(), children: null },
  parameters: { ...view({}, 700), docs: { description: { component: "The full-screen step, its name, the group's orb and the three-step mark." } } },
  render: (args) => (
    <Overlay {...args}><StartOrb groupId={GROUP} mode="MIXED" /><Title>{args.label}</Title><p className="start-line">One thing is said here, and one thing is done.</p></Overlay>
  ),
} satisfies Meta<typeof Overlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Step: Story = {};
export const FirstStepWithoutBack: Story = {
  render: (args) => <Overlay label={args.label} onClose={args.onClose}><Title>{args.label}</Title></Overlay>,
};
export const Marks: Story = { render: () => <div>{([0, 1, 2] as const).map((at) => <Mark key={at} at={at} />)}</div> };
