import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn } from "storybook/test";
import { AssetChoice } from "./PayFields.tsx";

const meta = {
  title: "UI/AssetChoice",
  component: AssetChoice,
  parameters: { docs: { description: { component: "XLM or USDC, as two radios. Use it where exactly these two can be chosen; not for a list of tokens." } } },
  args: { legend: "Asset", name: "asset", value: "XLM", onChange: fn() },
  argTypes: { value: { control: "inline-radio", options: ["XLM", "USDC"] } },
  render: function Chosen(args) {
    const [value, setValue] = useState(args.value);
    return <AssetChoice {...args} value={value} onChange={(a) => { setValue(a); args.onChange(a); }} />;
  },
} satisfies Meta<typeof AssetChoice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ChangesCoinWithTheKeyboard: Story = {
  name: "Changes coin with the keyboard",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.tab();
    await expect(canvas.getByRole("radio", { name: "XLM" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect(canvas.getByRole("radio", { name: "USDC" })).toBeChecked();
    await expect(args.onChange).toHaveBeenCalledWith("USDC");
  },
};
export const Fee: Story = { args: { legend: "Pay the network fee in", value: "USDC" } };
