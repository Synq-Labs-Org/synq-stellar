import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { Confirm } from "./Confirm.tsx";

const meta = {
  title: "UI/Confirm",
  component: Confirm,
  parameters: { docs: { description: { component:
    "Asks once more, in place, before something that cannot be taken back lightly. Do not use it for signing money: that has a review of its own." } } },
  args: { label: "Remove", name: "Remove @ravi", question: "Remove @ravi? Neither of you can message the other.", yes: "Remove", disabled: false, onYes: fn() },
  argTypes: { label: { control: "text" } },
} satisfies Meta<typeof Confirm>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ConfirmsWithTheKeyboard: Story = {
  name: "Confirms with the keyboard",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    const yes = canvas.getByRole("button", { name: "Remove" });
    await expect(yes).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onYes).toHaveBeenCalledOnce();
  },
};
export const Asking: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Remove @ravi" }));
    await waitFor(() => expect(canvas.getByRole("group", { name: "Remove @ravi" })).toBeVisible());
  },
};
export const EscapeGoesBack: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Remove @ravi" }));
    await userEvent.keyboard("{Escape}");
    await expect(canvas.getByRole("button", { name: "Remove @ravi" })).toHaveFocus();
    await expect(args.onYes).not.toHaveBeenCalled();
  },
};
export const KeepAsItIs: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Remove @ravi" }));
    await userEvent.click(canvas.getByRole("button", { name: "Keep as it is" }));
    await expect(canvas.getByRole("button", { name: "Remove @ravi" })).toHaveFocus();
    await expect(args.onYes).not.toHaveBeenCalled();
  },
};
export const Disabled: Story = { args: { disabled: true } };
export const LongName: Story = { args: { question: "Remove Maximiliana Theodora Vanderbilt-Konstantinopolous of the Upper Valley? Neither of you can message the other. What was said stays readable." } };
