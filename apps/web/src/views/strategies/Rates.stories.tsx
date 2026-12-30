import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Market } from "@sync-stellar/schemas";
import { expect, fn } from "storybook/test";
import { contract, ready } from "../../../test/strategies/fixtures.ts";
import { width } from "../../../.storybook/frames.tsx";
import { Rates } from "./Rates.tsx";
import "../../styles/strategies.css";

const rates = [{
  id: "USDC supply", pool: contract("A"), evidence: "TESTNET_READ" as const, developerLiquidity: true, quality: "OK" as const,
  rateWad: "43000000000000000", type: "APY" as const, ledger: 900, observedAt: "2026-12-23T10:00:00.000Z",
}] as Market["rates"];

const meta = {
  title: "Strategies/Rates",
  component: Rates,
  args: { resource: ready(rates), onRetry: fn() },
  argTypes: { resource: { control: "object" } },
  parameters: { docs: { description: { component: "Lending rates as last read. A rate is what a pool paid lately, not a promise." } } },
  decorators: [width(720)],
} satisfies Meta<typeof Rates>;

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
export const None: Story = { args: { resource: ready([]) } };
export const Stale: Story = { args: { resource: ready([{ ...rates[0]!, quality: "STALE", reason: "The last reading is too old." }]) } };
