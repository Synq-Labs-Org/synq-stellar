import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { contract, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { NoWalletBanner } from "./SetUpPayments.tsx";

const ACCOUNT = /\/v1\/account$/;
const account = (smartAccount: string | null) => ({ smartAccount, passkeys: [], deployment: null });
const meta = {
  title: "Sign-in and account/NoWalletBanner",
  component: NoWalletBanner,
  parameters: { world: { replies: [ok(ACCOUNT, account(null))] }, docs: { description: { component: "One line on the home screen for a member with no wallet. It draws nothing while that is not known, and nothing once there is a wallet." } } },
  decorators: [width(520)],
} satisfies Meta<typeof NoWalletBanner>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OffersToCreateAWallet: Story = {
  name: "Offers to create a wallet",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("link", { name: "Create wallet" })).toBeVisible()); },
};
export const HasAWallet: Story = {
  parameters: { world: { replies: [ok(ACCOUNT, account(contract("A")))] } },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.queryByText("No wallet yet.")).toBeNull()); },
};
export const NotKnown: Story = { parameters: { world: { replies: [refused(ACCOUNT, "INTERNAL", 500)] } } };
