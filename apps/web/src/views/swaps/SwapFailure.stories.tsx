import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { ApiFailure } from "../../lib/api.ts";
import { SwapFailure } from "./Swap.tsx";

const meta = {
  title: "Wallet and payments/SwapFailure",
  component: SwapFailure,
  parameters: { docs: { description: { component: "Why a swap was refused, in words, naming what the server could not use. Nothing shows without an error." } } },
  decorators: [width(520)],
  args: { error: new ApiFailure("NOT_ENOUGH_FUNDS", 409, null, "XLM"), what: "Getting a quote" },
  argTypes: { error: { control: false } },
} satisfies Meta<typeof SwapFailure>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysWhatIsMissing: Story = {
  name: "Says what is missing",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Not enough XLM.")).toBeVisible()); },
};
export const Unavailable: Story = { args: { error: new ApiFailure("CAPABILITY_UNAVAILABLE", 503, null, "swaps.route") } };
export const Other: Story = { args: { error: new ApiFailure("NETWORK") } };
export const NoError: Story = { args: { error: null } };
