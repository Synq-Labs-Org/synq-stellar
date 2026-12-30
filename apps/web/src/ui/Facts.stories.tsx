import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { contract, LONG_NAME } from "../../.storybook/example.ts";
import { Facts } from "./components.tsx";

const meta = {
  title: "UI/Facts",
  component: Facts,
  parameters: { docs: { description: { component:
    "Label and value rows. An amount that could not be read says Not known, never 0. Do not use it for a list of things; those are rows." } } },
  args: { items: [["Minimum", "1.00 USDC"], ["Price", "Not known"], ["Held", "0 USDC"]] },
} satisfies Meta<typeof Facts>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysWhenAValueIsNotKnown: Story = {
  name: "Says when a value is not known",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Not known")).toBeVisible()); },
};
export const LongValues: Story = { args: { items: [["Recipient contract", <code key="a">{contract("A")}</code>], ["Name", LONG_NAME]] } };
export const Phone: Story = { ...LongValues, globals: { viewport: { value: "phone", isRotated: false } } };
