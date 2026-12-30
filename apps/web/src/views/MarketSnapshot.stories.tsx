import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../.storybook/frames.tsx";
import { market } from "../../.storybook/vault.ts";
import { MarketSnapshot } from "./Vault.tsx";

const meta = {
  title: "Wallet and payments/MarketSnapshot",
  component: MarketSnapshot,
  parameters: { docs: { description: { component: "The prices the pool was last read with, each with its source and how good it is. Not a price to trade on." } } },
  decorators: [width(600)],
  args: { market: market() },
  argTypes: { market: { control: false } },
} satisfies Meta<typeof MarketSnapshot>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AgeUnknown: Story = { args: { market: market({ quality: "MISSING", ageSeconds: null, observations: [] }) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
