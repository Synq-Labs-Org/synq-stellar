import type { Meta, StoryObj } from "@storybook/react-vite";
import { RulesSheet } from "./RulesSheet.tsx";
import "../decisions-tab.css";

const meta = {
  title: "Decisions/Every rule",
  component: RulesSheet,
  args: { children: <p>Every term, word for word.</p> },
  parameters: { docs: { description: { component: "The way to every term. Its contents come from the signed bytes." } } },
} satisfies Meta<typeof RulesSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};
export const Open: Story = {
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Read every rule" })); },
};
