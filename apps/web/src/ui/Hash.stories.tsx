import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { TX } from "../../.storybook/example.ts";
import { setExample } from "../lib/example.ts";
import { Hash } from "./PayParts.tsx";

const meta = {
  title: "Wallet and payments/Hash",
  component: Hash,
  parameters: { docs: { description: { component: "A transaction hash on a money page: a link to the explorer, or plain text where the data is made up." } } },
  args: { hash: TX },
} satisfies Meta<typeof Hash>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LinksToTheTransaction: Story = {
  name: "Links to the transaction",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("link")).toBeVisible()); },
};
export const ExampleData: Story = {
  beforeEach: () => { setExample(true); return () => setExample(false); },
  play: async ({ canvas }) => { await expect(canvas.queryByRole("link")).toBeNull(); },
};
