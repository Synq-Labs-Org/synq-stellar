import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../.storybook/frames.tsx";
import { Broken } from "./components.tsx";

const meta = {
  title: "UI/Broken",
  component: Broken,
  parameters: { docs: { description: { component:
    "A long amount that may wrap only between its groups of digits, never inside one. Use it for money figures in narrow places; not for names or hashes." } } },
  decorators: [width(220)],
  args: { text: "12,486.5 USDC" },
} satisfies Meta<typeof Broken>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Zero: Story = { args: { text: "0 USDC" } };
export const NotKnown: Story = { args: { text: "Not known" } };
export const LargestAmount: Story = {
  args: { text: "17,014,118,346,046,923,173,168,730,371,588.4105727 USDC" },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelectorAll("wbr").length).toBeGreaterThan(5);
    const figure = canvasElement.querySelector(".figure-text")!;
    await expect(figure.textContent).toBe("17,014,118,346,046,923,173,168,730,371,588.4105727 USDC");
  },
};
