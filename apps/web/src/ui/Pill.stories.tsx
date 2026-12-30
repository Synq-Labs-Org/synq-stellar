import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { Pill } from "./components.tsx";

const meta = {
  title: "UI/Pill",
  component: Pill,
  parameters: { docs: { description: { component:
    "The app's button, words only; with `href` it is a link. Use one white pill for the main act of a page; do not use it for a choice between things or for a control that is only an icon." } } },
  args: { kind: "pri", children: "Deposit", onClick: fn(), disabled: false },
  argTypes: {
    kind: { control: "inline-radio", options: ["pri", "ink", "sur", "bg"] },
    children: { control: "text" },
    href: { control: "text" },
    disabled: { control: "boolean" },
  },
} satisfies Meta<typeof Pill>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WorksWithEnterAndSpace: Story = {
  name: "Works with Enter and Space",
  play: async ({ args, canvas, userEvent }) => {
    const button = canvas.getByRole("button", { name: "Deposit" });
    await expect(button).toHaveAttribute("type", "button");
    await userEvent.tab();
    await expect(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await expect(args.onClick).toHaveBeenCalledTimes(2);
  },
};
export const Ink: Story = { args: { kind: "ink", children: "Add money" } };
export const Quiet: Story = { args: { kind: "sur", children: "Refresh" } };
export const QuietOnACard: Story = {
  args: { kind: "bg", children: "Not now" },
  decorators: [(Story) => <div className="section card"><Story /></div>],
};
export const Disabled: Story = {
  args: { disabled: true, children: "Sign with passkey" },
  play: async ({ args, canvas }) => {
    canvas.getByRole<HTMLButtonElement>("button").click();
    await expect(args.onClick).not.toHaveBeenCalled();
  },
};
export const AsALink: Story = {
  args: { href: "#/wallet/send", children: "Send money" },
  play: async ({ canvas }) => { await expect(canvas.getByRole("link", { name: "Send money" })).toHaveAttribute("href", "#/wallet/send"); },
};
export const LongWords: Story = { args: { children: "Allow the group to bring back what this withdrawal still lacks" } };
export const Phone: Story = { ...LongWords, globals: { viewport: { value: "phone", isRotated: false } } };
