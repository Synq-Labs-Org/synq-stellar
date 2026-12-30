import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { Avatar } from "./icons.tsx";

const meta = {
  title: "UI/Avatar",
  component: Avatar,
  parameters: { docs: { description: { component:
    "A coloured initial for a person without a photo. The name is always written beside it; do not use it as the only way to tell two people apart." } } },
  args: { name: "Ada Example", seed: "ada", size: 40, square: false },
} satisfies Meta<typeof Avatar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const StaysSilentToScreenReaders: Story = {
  name: "Stays silent to screen readers",
  play: async ({ canvasElement }) => {
    const mark = canvasElement.querySelector(".avatar")!;
    await expect(mark).toHaveAttribute("data-initial", "A");
    await expect(mark).toHaveAttribute("aria-hidden", "true");
  },
};
export const Square: Story = { args: { square: true } };
export const NoLetter: Story = {
  args: { name: "!!!" },
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector(".avatar")).toHaveAttribute("data-initial", "?"); },
};
export const OtherScript: Story = { args: { name: "Мария" } };
export const SixteenColours: Story = {
  render: (args) => <div className="row">{Array.from({ length: 16 }, (_, i) => <Avatar key={i} {...args} name={`M ${i}`} seed={`member-${i}`} />)}</div>,
};
