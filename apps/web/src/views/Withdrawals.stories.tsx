import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { GROUP, never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { health, otherRedemption, redemption, vaultView } from "../../.storybook/vault.ts";
import { asked } from "../../.storybook/world.ts";
import { Withdrawals } from "./Withdrawals.tsx";

const LIST = /\/redemptions$/;
const list = (...redemptions: unknown[]) => ({ replies: [ok(LIST, { redemptions }), health()] });

const meta = {
  title: "Wallet and payments/Withdrawals",
  component: Withdrawals,
  parameters: { ...view(list(redemption(), otherRedemption), 720), docs: { story: { inline: false, iframeHeight: 720 }, description: { component:
    "Asking for your money back, and following it until it is paid. It works with every optional service down." } } },
  args: { groupId: GROUP, vault: vaultView(), loading: false, revision: "0", onChanged: fn() },
  argTypes: { vault: { control: false } },
} satisfies Meta<typeof Withdrawals>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const FillsInEverythingAvailableWithoutSending: Story = {
  name: "Fills in everything available without sending",
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole("article", { name: "Withdrawal 7" });
    await userEvent.click(canvas.getByRole("button", { name: "Everything available" }));
    await expect(canvas.getByRole("button", { name: "Review request" })).toBeEnabled();
    await expect(asked.filter((a) => a.method === "POST")).toHaveLength(0);
  },
};
export const None: Story = { parameters: { world: list() } };
export const NoShareFree: Story = { args: { vault: vaultView({}, { myLockedShares: "5000000000" }) } };
export const ValueNotKnown: Story = {
  args: { vault: vaultView({ quality: "STALE" }) },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText(/cannot be read right now/)).toBeVisible()); },
};
export const VaultStillLoading: Story = { args: { vault: null, loading: true } };
export const ListLoading: Story = { parameters: { world: { replies: [never(LIST), health()] } } };
export const ListNotRead: Story = { parameters: { world: { replies: [refused(LIST, "INTERNAL", 500), health()] } } };
export const PayerStopped: Story = {
  parameters: { world: { replies: [ok(LIST, { redemptions: [redemption({ reason: "READY_TO_PAY" })] }), health("withdrawals")] } },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText(/service that pays is not running/)).toBeVisible()); },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
