import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { view } from "../../../.storybook/frames.tsx";
import { SWAP_ID, swapStartedHere, swapWorld } from "../../../.storybook/swaps.ts";
import { SwapView } from "./Swap.tsx";

const meta = {
  title: "Wallet and payments/SwapView",
  component: SwapView,
  parameters: { ...view(swapWorld(), 900), docs: { story: { inline: false, iframeHeight: 900 }, description: { component: "The swap page: asking for a quote, or one swap when the address names it." } } },
  beforeEach: swapStartedHere,
  args: { id: null },
} satisfies Meta<typeof SwapView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsTheSwapPage: Story = {
  name: "Shows the swap page",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("heading", { name: "Swap" })).toBeVisible()); },
};
export const OneSwap: Story = { args: { id: SWAP_ID } };
