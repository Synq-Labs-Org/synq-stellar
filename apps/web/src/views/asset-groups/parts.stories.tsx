import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { GROUP } from "../../../.storybook/example.ts";
import { AmountInput, AssetFailure, CoinBlock, CoinCards, ModeChoice, ShareRisk } from "./parts.tsx";

const meta = {
  title: "Groups/Coin pieces",
  component: CoinCards,
  subcomponents: { ModeChoice, AmountInput, CoinBlock, ShareRisk, AssetFailure },
  args: { value: "MIXED", onChange: fn() },
  parameters: { docs: { description: { component: "Pieces of the screens for groups that hold USDC, XLM or both." } } },
} satisfies Meta<typeof CoinCards>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Cards: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("radio", { name: "USDC" }));
    await expect(args.onChange).toHaveBeenCalledWith("USDC_ONLY");
  },
};
export const NothingChosen: Story = { args: { value: null } };
export const Meaning: Story = { render: () => <ModeChoice value="MIXED" onChange={fn()} /> };
export const Amount: Story = { render: () => <AmountInput label="USDC to add" value="100" onChange={fn()} /> };
export const AmountWrong: Story = { render: () => <AmountInput label="USDC to add" value="1,5x" onChange={fn()} /> };
export const Figures: Story = { render: () => <CoinBlock label="What the group holds" orb={GROUP} figures={[["USDC", "4800000000"], ["XLM", "0"]]} note="Read just now." /> };
export const FiguresNotKnown: Story = { render: () => <CoinBlock label="What the group holds" figures={[["USDC", null], ["XLM", null]]} /> };
export const Risk: Story = { render: () => <ShareRisk added={[1_000_000_000n, 4_000_000_000n]} example={{ shares: 100_000_000n, part: "10%", back: [1_000_000_000n, 4_000_000_000n] }} /> };
export const RiskBeforeAnAmount: Story = { render: () => <ShareRisk added={[0n, 0n]} example={null} /> };
export const Failed: Story = { render: () => <AssetFailure error={new Error("x")} what="Setting up the group" /> };
