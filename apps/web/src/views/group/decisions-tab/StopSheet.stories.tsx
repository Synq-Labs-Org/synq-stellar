import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import { StopButton, StopSheet } from "./StopSheet.tsx";
import "../decisions-tab.css";

const meta = {
  title: "Decisions/Stop",
  component: StopSheet,
  subcomponents: { StopButton },
  args: { paused: false, stopped: false, onPause: fn(), onStop: fn(), onClose: fn() },
  parameters: { docs: { description: { component: "Pause the group or stop the agent. What is done already is not offered again." } } },
} satisfies Meta<typeof StopSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ args, userEvent }) => {
    await userEvent.click(within(document.body).getByRole("button", { name: /^Pause the group/ }));
    await expect(args.onPause).toHaveBeenCalled();
  },
};
export const Paused: Story = { args: { paused: true } };
export const AgentStopped: Story = { args: { stopped: true } };
export const BothDone: Story = { args: { paused: true, stopped: true } };
export const Button: Story = { render: (args) => <StopButton paused={args.paused} stopped={args.stopped} onOpen={args.onClose} /> };
