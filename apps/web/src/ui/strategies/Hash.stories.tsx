import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { TX } from "../../../.storybook/example.ts";
import { Hash } from "./parts.tsx";

const meta = {
  title: "Strategies/Hash",
  component: Hash,
  parameters: { docs: { description: { component: "A transaction on a strategy screen: a link only when the data was read from testnet." } } },
  args: { hash: TX, origin: "TESTNET" },
  argTypes: { origin: { control: "inline-radio", options: ["TESTNET", "FIXTURE", "SERVER"] } },
} satisfies Meta<typeof Hash>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LinksToTheTransaction: Story = {
  name: "Links to the transaction",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("link")).toBeVisible()); },
};
export const ExampleData: Story = { args: { origin: "FIXTURE" }, play: async ({ canvas }) => { await expect(canvas.queryByRole("link")).toBeNull(); } };
export const ServersList: Story = { args: { origin: "SERVER" } };
