import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { all, ready, research } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { Research } from "./Research.tsx";
import "../../styles/strategies.css";

const meta = {
  title: "Strategies/Research",
  component: Research,
  args: { resource: all.research, onRetry: fn() },
  argTypes: { resource: { control: "object" } },
  parameters: { docs: { description: { component: "What was spent on paid research, with each receipt. An unknown payment stays held and is never shown as failed." } } },
  decorators: [width(720)],
} satisfies Meta<typeof Research>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Loading: Story = { args: { resource: { state: "loading" } } };
export const Failed: Story = {
  args: { resource: { state: "error", message: "No answer from the server." } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(args.onRetry).toHaveBeenCalled();
  },
};
export const Unavailable: Story = { args: { resource: { state: "unavailable", reason: "This server does not provide it yet." } } };
export const NothingBought: Story = { args: { resource: ready({ ...research, spentAtoms: "0", heldAtoms: "0", receipts: [] }) } };
export const BudgetUsed: Story = { args: { resource: ready({ ...research, spentAtoms: research.totalAtoms, heldAtoms: "0" }) } };
