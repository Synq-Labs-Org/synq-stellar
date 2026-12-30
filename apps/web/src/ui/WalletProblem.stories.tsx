import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { WalletError } from "../lib/walletAdapter.ts";
import { WalletProblem } from "./Approve.tsx";

const meta = {
  title: "Wallet and payments/WalletProblem",
  component: WalletProblem,
  parameters: { docs: { description: { component: "Why a browser wallet did not sign, in words. It shows nothing for any other error; use Failure for those." } } },
  args: { error: new WalletError("REFUSED") },
  argTypes: { error: { control: false } },
} satisfies Meta<typeof WalletProblem>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysNothingWasSent: Story = {
  name: "Says nothing was sent",
  play: async ({ canvas }) => { await expect(canvas.getByRole("status")).toHaveTextContent("Nothing was sent"); },
};
export const NoWallet: Story = { args: { error: new WalletError("UNAVAILABLE") } };
export const WrongNetwork: Story = { args: { error: new WalletError("NETWORK") } };
export const WrongAccount: Story = { args: { error: new WalletError("ACCOUNT") } };
export const AnotherError: Story = { args: { error: new Error("other") }, play: async ({ canvas }) => { await expect(canvas.queryByRole("status")).toBeNull(); } };
