import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ago, ahead } from "../../.storybook/example.ts";
import { TimeLeft } from "./PayParts.tsx";

const meta = {
  title: "Wallet and payments/TimeLeft",
  component: TimeLeft,
  parameters: { docs: { description: { component: "How long an approval can still be used. A clock running out never says that something failed." } } },
  args: { until: ahead(1.5) },
} satisfies Meta<typeof TimeLeft>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const CountsTheSecondsLeft: Story = {
  name: "Counts the seconds left",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText(/seconds more/)).toBeVisible()); },
};
export const Minutes: Story = { args: { until: ahead(9) } };
export const TimeIsUp: Story = { args: { until: ago(1) }, play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText(/Waiting for the ledger/)).toBeVisible()); } };
export const NotKnown: Story = { args: { until: null } };
