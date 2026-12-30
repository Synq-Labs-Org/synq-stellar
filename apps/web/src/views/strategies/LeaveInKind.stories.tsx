import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { all, holdings, ready } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { LeaveInKind } from "./Holdings.tsx";
import "../../styles/strategies.css";

const meta = {
  title: "Strategies/LeaveInKind",
  component: LeaveInKind,
  args: { resource: all.holdings, onLeaveInKind: fn() },
  argTypes: { resource: { control: "object" } },
  parameters: { docs: { description: { component: "The way out with a share of each token instead of USDC. It draws nothing until the holdings are read and leaving is possible." } } },
  decorators: [width(460)],
} satisfies Meta<typeof LeaveInKind>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NothingToLeaveWith: Story = { args: { resource: ready({ ...holdings, holdings: [] }) } };
export const NotReadYet: Story = { args: { resource: { state: "loading" } } };
