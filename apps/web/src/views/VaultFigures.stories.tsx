import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { TX } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { vaultView } from "../../.storybook/vault.ts";
import { VaultFigures } from "./Vault.tsx";

const meta = {
  title: "Wallet and payments/VaultFigures",
  component: VaultFigures,
  parameters: { docs: { description: { component: "A pool's confirmed figures and your share of them. What is not known is said so, never shown as zero." } } },
  decorators: [width(600)],
  args: { vault: vaultView(), onReload: fn() },
  argTypes: { vault: { control: false } },
} satisfies Meta<typeof VaultFigures>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ReloadsTheFigures: Story = {
  name: "Reloads the figures",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Reload" }));
    await expect(args.onReload).toHaveBeenCalled();
  },
};
export const Empty: Story = { args: { vault: vaultView({}, { navAtoms: "0", liquidAtoms: "0", reservedExitAtoms: "0", totalShares: "0", myShares: "0" }) } };
export const ValueNotKnown: Story = {
  args: { vault: vaultView({}, { navAtoms: null }) },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Not known")).toBeVisible()); },
};
export const NothingRead: Story = { args: { vault: vaultView({ confirmed: null }) } };
export const Stale: Story = { args: { vault: vaultView({ quality: "STALE" }) } };
export const MoreReservedThanCash: Story = { args: { vault: vaultView({}, { reservedExitAtoms: "9900000000" }) } };
export const Pending: Story = { args: { vault: vaultView({ pending: [{ finality: "PENDING", state: "SUBMITTED", txHash: TX }, { finality: "UNKNOWN", state: "UNKNOWN", txHash: null }] }) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
