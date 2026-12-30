import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { DataClass } from "./parts.tsx";

const meta = {
  title: "Strategies/DataClass",
  component: DataClass,
  parameters: { docs: { description: { component: "Where a value was read from, in words, as the server classes it." } } },
  args: { evidence: "TESTNET_LIVE" },
  argTypes: { evidence: { control: "select", options: ["LOCAL_UNIT", "LOCAL_UPSTREAM", "TESTNET_READ", "TESTNET_LIVE"] } },
} satisfies Meta<typeof DataClass>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysWhereTheDataIsFrom: Story = {
  name: "Says where the data is from",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Testnet")).toBeVisible()); },
};
export const ReadFromTestnet: Story = { args: { evidence: "TESTNET_READ" } };
export const LocalTestData: Story = { args: { evidence: "LOCAL_UPSTREAM" } };
export const ExampleData: Story = { args: { evidence: "LOCAL_UNIT" } };
