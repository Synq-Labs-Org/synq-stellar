import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor, within } from "storybook/test";
import { Sheet } from "./Sheet.tsx";

const meta = {
  title: "UI/Sheet",
  component: Sheet,
  args: { title: "Add money", onClose: fn(), children: <><p>What this step asks.</p><button type="button">Continue</button></> },
  parameters: { docs: { story: { inline: false, iframeHeight: 500 }, description: { component:
    "The one panel over the page. The keyboard stays in it, Escape and a tap outside close it. While something is on its way it is `locked` and cannot be closed." } } },
} satisfies Meta<typeof Sheet>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The sheet stands on the page, not inside the story's box. */
const page = () => within(document.body);

export const Open: Story = {
  play: async ({ args, userEvent }) => {
    const close = page().getByRole("button", { name: "Close" });
    await waitFor(() => expect(close).toHaveFocus());
    await userEvent.tab({ shift: true });
    await expect(page().getByRole("button", { name: "Continue" })).toHaveFocus();
    await userEvent.tab();
    await expect(close).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect(args.onClose).toHaveBeenCalledTimes(1);
  },
};
export const WithAStepBefore: Story = { args: { onBack: fn() } };
/** Something is on its way: only the close button closes it. */
export const Stays: Story = {
  args: { stay: true, onBack: fn() },
  play: async ({ args, userEvent }) => {
    await expect(page().getByRole("button", { name: "Back" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect(args.onClose).not.toHaveBeenCalled();
  },
};
