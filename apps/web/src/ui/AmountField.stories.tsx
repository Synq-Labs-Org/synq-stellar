import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn } from "storybook/test";
import { width } from "../../.storybook/frames.tsx";
import { AmountField, amountOf } from "./PayFields.tsx";

const meta = {
  title: "UI/AmountField",
  component: AmountField,
  parameters: { docs: { description: { component:
    "Where a person types an amount of money. It keeps the text as typed: check it with `amountOf` (whole smallest units, never floating point). Do not use it to show an amount." } } },
  decorators: [width(420)],
  args: { label: "Amount", hint: "In USDC", value: "", onChange: fn(), invalid: false, placeholder: "0" },
  render: function Typed(args) {
    const [value, setValue] = useState(args.value);
    return <AmountField {...args} value={value} onChange={(next) => { setValue(next); args.onChange(next); }} />;
  },
} satisfies Meta<typeof AmountField>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const TakesATypedAmount: Story = {
  name: "Takes a typed amount",
  play: async ({ args, canvas, userEvent }) => {
    const field = canvas.getByRole("textbox", { name: "Amount" });
    await userEvent.type(field, "12.5");
    await expect(field).toHaveValue("12.5");
    await expect(field).toHaveAttribute("inputmode", "decimal");
    await expect(args.onChange).toHaveBeenLastCalledWith("12.5");
    await expect(amountOf("12.5")).toEqual({ atoms: "125000000" });
  },
};
export const Empty: Story = {};
export const Zero: Story = { args: { value: "0" } };
export const Pasted: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("textbox"));
    await userEvent.paste("17014118346045.7303715");
    await expect(canvas.getByRole("textbox")).toHaveValue("17014118346045.7303715");
  },
};
export const Refused: Story = {
  args: { value: "1,000", invalid: true, hint: "Enter an amount such as 12.5, with at most 7 decimals and no commas." },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("textbox")).toHaveAttribute("aria-invalid", "true");
    await expect("problem" in amountOf("1,000") && "problem" in amountOf("0.00000001") && "problem" in amountOf("0")).toBe(true);
  },
};
export const VeryLarge: Story = { args: { value: "170141183460469231731687303715884105727" } };
export const Phone: Story = { ...VeryLarge, globals: { viewport: { value: "phone", isRotated: false } } };
