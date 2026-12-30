import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { setExample } from "../lib/example.ts";
import { ExampleNotice } from "./PayParts.tsx";

const meta = {
  title: "Wallet and payments/ExampleNotice",
  component: ExampleNotice,
  parameters: { docs: { description: { component: "The banner of the app's browser preview, saying that every amount is made up. The real app never shows it." } } },
  beforeEach: () => { setExample(true); return () => setExample(false); },
} satisfies Meta<typeof ExampleNotice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysThatTheDataIsMadeUp: Story = {
  name: "Says that the data is made up",
  play: async ({ canvas }) => { await expect(canvas.getByRole("status")).toHaveTextContent("Example data."); },
};
export const InTheRealApp: Story = {
  beforeEach: () => { setExample(false); },
  play: async ({ canvas }) => { await expect(canvas.queryByRole("status")).toBeNull(); },
};
