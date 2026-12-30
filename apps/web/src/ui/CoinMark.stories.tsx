import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { CoinMark, UsdcMark, XlmMark } from "./Coin.tsx";

const meta = {
  title: "UI/CoinMark",
  component: CoinMark,
  subcomponents: { UsdcMark, XlmMark },
  parameters: { docs: { description: { component: "The marks of the two coins, drawn here. Decorative: the coin's name is always written beside them." } } },
  args: { coin: "USDC", size: 40 },
  argTypes: { coin: { control: "inline-radio", options: ["USDC", "XLM"] } },
} satisfies Meta<typeof CoinMark>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const IsHiddenFromScreenReaders: Story = {
  name: "Is hidden from screen readers",
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector("svg.coin")).toHaveAttribute("aria-hidden", "true"); },
};
export const Both: Story = { render: () => <div className="row"><UsdcMark /><XlmMark /><UsdcMark size={16} /><XlmMark size={16} /></div> };
