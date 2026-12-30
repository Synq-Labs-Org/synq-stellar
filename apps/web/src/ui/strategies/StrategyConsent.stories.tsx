import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { contract } from "../../../.storybook/example.ts";
import { StrategyConsent } from "./consent.tsx";

const [a, b, c] = [contract("A"), contract("B"), contract("C")];
const strategy = (name: string) => ({ kind: "STRATEGY" as const, name });

const meta = {
  title: "Strategies/StrategyConsent",
  component: StrategyConsent,
  parameters: { docs: { description: { component:
    "What a member is told before approving a mandate that lets the group use a strategy. It shows nothing for lending only; an address it does not know is treated as a strategy." } } },
  args: { pools: [a, b], kinds: new Map<string, { kind: "LENDING" | "STRATEGY"; name: string }>([[a, { kind: "LENDING", name: "Blend" }], [b, strategy("Fixed yield")]]) },
  argTypes: { pools: { control: false }, kinds: { control: false } },
} satisfies Meta<typeof StrategyConsent>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NamesTheStrategyConsentedTo: Story = {
  name: "Names the strategy consented to",
  play: async ({ canvas }) => { await expect(canvas.getByRole("status")).toHaveTextContent("Fixed yield"); },
};
export const TwoStrategies: Story = { args: { kinds: new Map([[a, strategy("Fixed yield")], [b, strategy("Held token")]]) } };
export const OneNotKnown: Story = { args: { pools: [a, c] } };
export const NoneKnown: Story = { args: { kinds: new Map() } };
export const LendingOnly: Story = { args: { pools: [a] }, play: async ({ canvas }) => { await expect(canvas.queryByRole("status")).toBeNull(); } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
