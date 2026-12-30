import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { all, proposal, ready } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { ProposedMove } from "./ProposedMove.tsx";
import "../../styles/strategies.css";

const meta = {
  title: "Strategies/ProposedMove",
  component: ProposedMove,
  args: { resource: all.proposal, onRetry: fn() },
  argTypes: { resource: { control: "object" } },
  parameters: { docs: { description: { component: "A move the group's planner suggests, next to doing nothing. It moves nothing by itself." } } },
  decorators: [width(720)],
} satisfies Meta<typeof ProposedMove>;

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
export const NothingToPropose: Story = { args: { resource: ready(null) } };
export const Holding: Story = { args: { resource: ready({ ...proposal, moves: [], reasons: ["NO_BETTER_MOVE"] }) } };
