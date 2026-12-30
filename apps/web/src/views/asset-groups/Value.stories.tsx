import type { Meta, StoryObj } from "@storybook/react-vite";
import { balances, NOW } from "../group/decisions-tab/story-data.ts";
import { Value } from "./Value.tsx";

const written = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const priced = (minutes: number | null, low = "4800000000", high = "4900000000") => ({
  ...balances(), value: { status: "OK" as const, asset: "USDC" as const, lowAtoms: low, highAtoms: high,
    prices: [{ source: "REFLECTOR" as const, pair: "XLM/USD" as const, time: minutes === null ? null : written(minutes) }] },
});

const meta = {
  title: "Groups/Estimated value",
  component: Value,
  args: { balances: priced(2) as never, readAt: "just now", terms: null, now: NOW },
  parameters: { docs: { description: { component: "An estimate of the whole value of a two-coin group, with the age and source of its prices. Never a payment." } } },
} satisfies Meta<typeof Value>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Range: Story = {};
export const OneFigure: Story = { args: { balances: priced(2, "4800000000", "4800000000") as never } };
export const PriceTooOld: Story = { args: { balances: priced(600) as never } };
export const PriceNotRead: Story = { args: { balances: priced(null) as never } };
export const NoEstimate: Story = { args: { balances: balances() as never } };
