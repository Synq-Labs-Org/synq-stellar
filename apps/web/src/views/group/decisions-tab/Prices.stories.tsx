import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { Prices, PriceWarnings } from "./Prices.tsx";
import { BYTES, VAULT_SOURCES } from "./story-data.ts";
import "../decisions-tab.css";

const source = { reflector: BYTES.pool, chainlink: BYTES.vault, feedXlm: "1".repeat(64), feedUsdc: "2".repeat(64) };
const meta = {
  title: "Decisions/Prices",
  component: Prices,
  subcomponents: { PriceWarnings },
  args: { vault: VAULT_SOURCES },
  parameters: { docs: { description: { component: "Where prices come from. No one signs these." } } },
  decorators: [width(400)],
} satisfies Meta<typeof Prices>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoPrice: Story = {};
export const TwoSources: Story = { args: { vault: { ...VAULT_SOURCES, pricedDepositSwitch: true, priceSources: [source] } } };
export const NotTheExpectedOnes: Story = { args: { vault: { ...VAULT_SOURCES, matchesRegistry: false } } };
export const NotReadable: Story = { args: { vault: null } };
