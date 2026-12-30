import type { Meta, StoryObj } from "@storybook/react-vite";
import { StateTag } from "./parts.tsx";

const meta = {
  title: "Business/StateTag",
  component: StateTag,
  args: { status: "confirmed", label: "Paid" },
  argTypes: { status: { control: "select", options: ["pending", "submitted", "confirmed", "failed", "unknown"] } },
  parameters: { docs: { description: { component: "An invoice's state, told by shape and words, not colour alone. “Confirmed” is only for what the ledger shows." } } },
} satisfies Meta<typeof StateTag>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Waiting: Story = { args: { status: "pending", label: "Not paid yet" } };
export const Sent: Story = { args: { status: "submitted", label: "Being paid" } };
export const Failed: Story = { args: { status: "failed", label: "Void" } };
export const NotKnown: Story = { args: { status: "unknown", label: "Not known" } };
