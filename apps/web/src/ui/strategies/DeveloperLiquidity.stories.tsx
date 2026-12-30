import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { DeveloperLiquidity } from "./parts.tsx";

const meta = {
  title: "Strategies/DeveloperLiquidity",
  component: DeveloperLiquidity,
  parameters: { docs: { description: { component: "The mark on anything whose market was filled by the developer, so that its prices are not taken for a real market's." } } },
} satisfies Meta<typeof DeveloperLiquidity>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysWhoControlsTheLiquidity: Story = {
  name: "Says who controls the liquidity",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Developer-controlled liquidity")).toBeVisible()); },
};
