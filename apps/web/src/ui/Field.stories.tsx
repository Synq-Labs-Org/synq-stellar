import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../.storybook/frames.tsx";
import { Field } from "./components.tsx";

const meta = {
  title: "UI/Field",
  component: Field,
  parameters: { docs: { description: { component:
    "A label, its control and a hint. It gives the control an id so the label names it. Do not use it around a group of radios; use a fieldset." } } },
  decorators: [width(420)],
  args: { label: "Note", hint: "Optional, up to 140 characters.", children: (id: string) => <input id={id} /> },
  argTypes: { children: { control: false } },
} satisfies Meta<typeof Field>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const FocusesFromItsLabel: Story = {
  name: "Focuses from its label",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("Note"));
    await expect(canvas.getByRole("textbox", { name: "Note" })).toHaveFocus();
  },
};
export const NoHint: Story = { args: { hint: "" } };
export const Choosing: Story = {
  args: { label: "Open for", hint: "", children: (id: string) => <select id={id}><option>1 day</option><option>7 days</option></select> },
};
