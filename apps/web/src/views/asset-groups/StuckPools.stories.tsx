import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import * as made from "../group/money-tab/story-data/world.tsx";
import { StuckCash, StuckPools, type PoolStanding } from "./StuckPools.tsx";
import "../group/money-tab/sheets.css";

const pools = (state: PoolStanding) => [{ leg: { kind: "Pool" as const, pool: made.signed.pool, coin: "USDC" as const }, state }];

const meta = {
  title: "Groups/Money/Stuck pools",
  component: StuckPools,
  subcomponents: { StuckCash },
  args: { balances: made.balances(), mine: 400_000_000n, pools: pools("unknown"), given: [], onGive: fn() },
  parameters: { docs: { description: { component: "What can be given up when taking money out. Nothing is ever ticked for the member." } } },
} satisfies Meta<typeof StuckPools>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NotKnown: Story = {
  play: async ({ canvas }) => { await expect(canvas.getByRole("checkbox", { name: /in lending pool/ })).not.toBeChecked(); },
};
export const CannotPay: Story = { args: { pools: pools("cannot") } };
export const CanPay: Story = { args: { pools: pools("can") } };
export const CashCovers: Story = { args: { pools: pools("covered"), onAnyway: fn() } };
export const OfferedAnyway: Story = { args: { pools: pools("can"), anyway: true } };
export const NothingInAPool: Story = { args: { pools: [] } };
export const CannotBeRead: Story = { args: { balances: null, unread: true } };
export const CoinThatCannotBeSent: Story = {
  render: () => <StuckCash legs={[{ kind: "Free", coin: "XLM" }]} given={[]} onGive={fn()} />,
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("If a coin itself can't be sent"));
    await expect(canvas.getByRole("checkbox")).not.toBeChecked();
  },
};
