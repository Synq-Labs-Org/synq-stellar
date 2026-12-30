import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Transaction } from "@sync-stellar/schemas";
import { expect, waitFor } from "storybook/test";
import { TX } from "../../.storybook/example.ts";
import { TransactionLine } from "./components.tsx";

const tx = (state: Transaction["state"], finality: Transaction["finality"]) => ({ state, finality, txHash: TX }) as Transaction;

const meta = {
  title: "UI/TransactionLine",
  component: TransactionLine,
  parameters: { docs: { description: { component:
    "One transaction on one line: its state, what it was and its hash. Do not use it for a payment of a person's own money, which has its own rows." } } },
  args: { title: "Deposit", transaction: tx("SUBMITTED", "PENDING"), expired: false },
} satisfies Meta<typeof TransactionLine>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NothingSent: Story = { args: { transaction: { state: "PROPOSED", finality: "PENDING" } as Transaction } };
export const Confirmed: Story = { args: { transaction: tx("CONFIRMED", "CONFIRMED") } };
export const Failed: Story = { args: { transaction: tx("FAILED", "FAILED") } };
export const OutcomeNotKnown: Story = {
  args: { transaction: tx("UNKNOWN", "UNKNOWN") },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText(/do not send it again/)).toBeVisible()); },
};
export const Expired: Story = { args: { transaction: tx("FAILED", "FAILED"), expired: true } };
export const LongTitle: Story = { args: { title: "Allow the group to bring back what this withdrawal still lacks, plus a margin" } };
export const Phone: Story = { ...LongTitle, globals: { viewport: { value: "phone", isRotated: false } } };
