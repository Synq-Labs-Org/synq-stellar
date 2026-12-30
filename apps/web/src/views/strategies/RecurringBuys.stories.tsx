import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { all, ready, schedules } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { RecurringBuys } from "./RecurringBuys.tsx";
import "../../styles/strategies.css";

const one = schedules[0]!;
const meta = {
  title: "Strategies/RecurringBuys",
  component: RecurringBuys,
  args: { resource: all.schedules, onRetry: fn() },
  argTypes: { resource: { control: "object" }, controls: { control: false } },
  parameters: { docs: { description: { component: "The group's recurring buys and what became of each purchase. A missed purchase is not made up later." } } },
  decorators: [width(520)],
} satisfies Meta<typeof RecurringBuys>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const None: Story = { args: { resource: ready([]) } };
export const WaitingForApprovals: Story = { args: { resource: ready([{ ...one, status: "PROPOSED", history: [], spentAtoms: "0", nextOpensAt: null }]) } };
export const Stopped: Story = { args: { resource: ready([{ ...one, status: "STOPPED", reason: "MEMBERS_CHANGED", nextOpensAt: null }]) } };
export const ManySlots: Story = { args: { resource: ready([{ ...one, slots: 52 }]) } };
export const WithControls: Story = { args: { controls: { card: () => <div className="actions"><button type="button">Stop</button></div>, footer: <p className="pad muted">Controls are given by the page.</p> } } };
export const Loading: Story = { args: { resource: { state: "loading" } } };
export const Failed: Story = { args: { resource: { state: "error", message: "No answer from the server." } } };
