import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { contract, ok, refused, TX } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { Account } from "./Account.tsx";

const ACCOUNT = /\/v1\/account$/;
const none = { smartAccount: null, passkeys: [], deployment: null };
const meta = {
  title: "Sign-in and account/Account",
  component: Account,
  parameters: { world: { replies: [ok(ACCOUNT, none)] }, docs: { description: { component: "The notice that there is no wallet yet, with the way to make one. It shows nothing once there is one." } } },
  decorators: [width(520)],
} satisfies Meta<typeof Account>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OffersToCreateAWallet: Story = {
  name: "Offers to create a wallet",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("link", { name: "Create wallet" })).toBeVisible()); },
};
export const BeingCreated: Story = {
  parameters: { world: { replies: [ok(ACCOUNT, { smartAccount: null, passkeys: [], deployment: { executionId: "11111111-1111-4111-8111-111111111111", smartAccount: null, transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX } } })] } },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText(/Creating your account/)).toBeVisible()); await expect(canvas.queryByRole("link", { name: "Create wallet" })).toBeNull(); },
};
export const CreationFailed: Story = { parameters: { world: { replies: [ok(ACCOUNT, { smartAccount: null, passkeys: [], deployment: { executionId: "11111111-1111-4111-8111-111111111111", smartAccount: null, transaction: { finality: "FAILED", state: "FAILED", txHash: null } } })] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(ACCOUNT, "INTERNAL", 500)] } } };
export const HasAWallet: Story = {
  parameters: { world: { replies: [ok(ACCOUNT, { smartAccount: contract("A"), passkeys: [], deployment: null })] } },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.queryByText("No wallet yet.")).toBeNull()); },
};
