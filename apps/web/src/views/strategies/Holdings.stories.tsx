import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { all, holdings, NOW, ready, unpriced } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { Holdings } from "./Holdings.tsx";
import "../../styles/strategies.css";

const meta = {
  title: "Strategies/Holdings",
  component: Holdings,
  args: { resource: all.holdings, now: NOW, onRetry: fn(), onLeaveInKind: fn(), inKind: true, groupId: "" },
  argTypes: { resource: { control: "object" } },
  parameters: { docs: { description: { component: "What a group holds in strategies, what each could return now and what they share. A value that cannot be read is never shown as zero." } } },
  decorators: [width(760)],
} satisfies Meta<typeof Holdings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Loading: Story = { args: { resource: { state: "loading" } } };
export const Failed: Story = { args: { resource: { state: "error", message: "No answer from the server." } } };
export const Unavailable: Story = { args: { resource: { state: "unavailable", reason: "This server does not provide it yet." } } };
export const Nothing: Story = { args: { resource: ready({ idleAtoms: "0", holdings: [], shared: [], unknownExposureAtoms: "0" }) } };
export const PriceNotKnown: Story = { args: { resource: ready(unpriced) } };
export const DebtNotKnown: Story = { args: { resource: ready({ ...holdings, debtAtoms: null }) } };
export const AwayFromTheLimit: Story = {
  play: async ({ canvas, userEvent, args }) => {
    const button = canvas.queryByRole("button", { name: /in kind/i });
    if (button) {
      await userEvent.click(button);
      await expect(args.onLeaveInKind).toHaveBeenCalled();
    }
  },
};
