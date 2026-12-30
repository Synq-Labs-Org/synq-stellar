import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { page, view } from "../../.storybook/frames.tsx";
import { EVERYTHING, never, refused } from "../../.storybook/example.ts";
import { money } from "../../.storybook/money.ts";
import { copied } from "../../.storybook/world.ts";
import { Wallet } from "./Wallet.tsx";

const meta = {
  title: "Wallet and payments/Wallet",
  component: Wallet,
  parameters: { ...view({ replies: money() }, 800), docs: { story: { inline: false, iframeHeight: 800 }, description: { component:
    "A person's own money: balances, what waits for them and what happened, with adding and swapping in a panel over the page. Do not use it for a group's money." } } },
  decorators: [page("wallet")],
} satisfies Meta<typeof Wallet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NothingYet: Story = { parameters: { world: { replies: money({ atoms: "0", empty: true }) } } };
export const BalancesNotRead: Story = { parameters: { world: { replies: money({ atoms: null }) } } };
export const Loading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const Refused: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const Unavailable: Story = { parameters: { world: { replies: [refused(EVERYTHING)] } } };
export const Offline: Story = { parameters: { world: { offline: true, replies: [[EVERYTHING, () => Promise.reject(new TypeError("Failed to fetch"))]] } } };

/** The panel keeps the keyboard, Escape closes it and focus goes back to what opened it. */
export const AddMoneySheet: Story = {
  play: async ({ canvas }) => {
    const opener = await canvas.findByRole("button", { name: "Add money" });
    await userEvent.click(opener);
    // The panel stands on the page, not inside the story's box.
    const sheet = within(await within(document.body).findByRole("dialog", { name: "Add money" }));
    const close = sheet.getByRole("button", { name: "Close" });
    await expect(close).toHaveFocus();
    const copy = await sheet.findByRole("button", { name: "Copy address" });
    await userEvent.tab({ shift: true });
    await expect(copy).toHaveFocus();
    await userEvent.tab();
    await expect(close).toHaveFocus();
    await userEvent.click(copy);
    await waitFor(async () => expect(await sheet.findByText("Copied.")).toBeVisible());
    await expect(copied).toEqual([sheet.getByText(/^C[A-Z2-7]{55}$/).textContent]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(within(document.body).queryByRole("dialog")).toBeNull());
    await expect(opener).toHaveFocus();
  },
};
export const CopyRefused: Story = {
  parameters: { world: { replies: money(), clipboard: "refused" } },
  play: async ({ canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Add money" }));
    const sheet = within(document.body);
    await userEvent.click(await sheet.findByRole("button", { name: "Copy address" }));
    await waitFor(async () => expect(await sheet.findByText(/Copying is not available here/)).toBeVisible());
  },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
