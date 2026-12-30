import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { WhereItIs } from "./WhereItIs.tsx";
import * as made from "./story-data/world.tsx";

const meta = {
  title: "Groups/Money/Where it is",
  component: WhereItIs,
  args: { coins: ["USDC", "XLM"], balances: { ...made.balances(), readAt: "25 Dec 2026, 10:14" }, now: made.signed.now },
  parameters: { docs: { description: { component: "Cash and lent for each coin, with what lies behind them on a tap." } } },
  decorators: [width(720)],
} satisfies Meta<typeof WhereItIs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};
export const Opened: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /USDC cash/ }));
    await expect(canvas.getByText("Set aside for withdrawals")).toBeVisible();
  },
};
/** While a newer reading is awaited. */
export const Updating: Story = { args: { balances: null } };
export const Nothing: Story = { args: { balances: { ...made.empty(), readAt: "25 Dec 2026, 10:14" } } };
export const OneCoinNotSent: Story = { args: { balances: { ...made.balances({ assets: [] }), readAt: "25 Dec 2026, 10:14" } } };
export const UsdcOnly: Story = { args: { coins: ["USDC"] } };
export const PriceWithNoTime: Story = {
  args: { balances: { ...made.balances({ value: { status: "UNAVAILABLE", reason: "A price cannot be read", prices: [{ source: "CHAINLINK", pair: "XLM/USD", contract: made.signed.pool, time: null }] } }), readAt: "25 Dec 2026, 10:14" } },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: /XLM cash/ })); },
};
