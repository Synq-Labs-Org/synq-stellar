import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { Estimate } from "./parts.tsx";

const meta = {
  title: "Strategies/Estimate",
  component: Estimate,
  parameters: { docs: { description: { component: "The mark on a figure that is worked out and may not come true. Never put it on a figure read from the ledger." } } },
} satisfies Meta<typeof Estimate>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysItIsAnEstimate: Story = {
  name: "Says it is an estimate",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Estimate")).toBeVisible()); },
};
