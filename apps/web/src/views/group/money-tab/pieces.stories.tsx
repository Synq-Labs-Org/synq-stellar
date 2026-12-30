import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { Big, Choice, Coins } from "./pieces.tsx";

const meta = {
  title: "Groups/Money/Sheet pieces",
  component: Choice,
  subcomponents: { Big, Coins },
  args: { label: "When", value: "NOW", options: [["NOW", "Now"], ["QUEUE", "When cash is free"]], onChange: fn() },
  render: function Held(args) {
    const [value, setValue] = useState(args.value);
    return <Choice {...args} value={value} onChange={(v) => { setValue(v); args.onChange(v); }} />;
  },
  parameters: { docs: { description: { component: "The choice, the large figure and the coin chips of the Money tab's sheets." } } },
  decorators: [width(344)],
} satisfies Meta<typeof Choice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Main: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("radio", { name: "When cash is free" }));
    await expect(args.onChange).toHaveBeenCalledWith("QUEUE");
  },
};
export const Quiet: Story = { args: { quiet: true } };
export const ThreeChoices: Story = { args: { label: "What you add", value: "BOTH", options: [["BOTH", "Both coins"], ["USDC", "USDC only"], ["XLM", "XLM only"]] } };
export const Figure: Story = { render: () => <Big note="of your share">50%</Big> };
export const Chips: Story = { render: () => <Coins figures={[["USDC", "960000000"], ["XLM", "2400000000"]]} /> };
export const ChipsNotKnown: Story = { render: () => <Coins figures={[["USDC", null], ["XLM", "0"]]} /> };
export const ChipsVeryLarge: Story = { render: () => <Coins figures={[["USDC", "170141183460469231731687303715884105727"], ["XLM", "1"]]} /> };
