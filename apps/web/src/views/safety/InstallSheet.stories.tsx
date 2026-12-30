import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen } from "storybook/test";
import { InstallView } from "./InstallSheet.tsx";

const meta = { title: "Safety/Add to your phone", component: InstallView, args: { state: "offer", onAdd: fn(), onClose: fn() }, parameters: { layout: "fullscreen" } } satisfies Meta<typeof InstallView>;

export default meta;
type Story = StoryObj<typeof meta>;
const says = (text: string): NonNullable<Story["play"]> => async () => { await expect(await screen.findByRole("dialog")).toHaveTextContent(text); };

export const Offered: Story = {
  play: async ({ args, userEvent }) => {
    await userEvent.click(await screen.findByRole("button", { name: "Add to phone" }));
    await expect(args.onAdd).toHaveBeenCalledTimes(1);
  },
};
export const OnAnIPhone: Story = { args: { state: "iphone" }, play: says("Tap Add to Home Screen") };
export const Added: Story = { args: { state: "added" }, play: says("Sync is on your phone") };
