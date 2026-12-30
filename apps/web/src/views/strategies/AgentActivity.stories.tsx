import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { all, ready, runs } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { AgentActivity } from "./AgentActivity.tsx";
import "../../styles/strategies.css";

const meta = {
  title: "Strategies/AgentActivity",
  component: AgentActivity,
  args: { resource: all.runs, onRetry: fn() },
  argTypes: { resource: { control: "object" } },
  parameters: { docs: { description: { component: "What each agent run read, did and concluded. It is a record; nothing is approved here." } } },
  decorators: [width(720)],
} satisfies Meta<typeof AgentActivity>;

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
export const NoRuns: Story = { args: { resource: ready([]) } };
export const Refused: Story = { args: { resource: ready([{ ...runs[0]!, outcome: { kind: "REFUSED", reasons: ["CONCENTRATION_LIMIT"], move: null } }]) } };
