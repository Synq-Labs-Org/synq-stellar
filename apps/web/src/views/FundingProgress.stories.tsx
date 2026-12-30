import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { TX } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { credited, funding } from "../../.storybook/vault.ts";
import { FundingProgress } from "./Funding.tsx";

const meta = {
  title: "Wallet and payments/FundingProgress",
  component: FundingProgress,
  parameters: { docs: { description: { component: "How far one deposit has come. It is in the pool only once shares are credited; nothing earlier says so." } } },
  decorators: [width(560)],
  args: { funding: funding({ state: "SOURCE_CONFIRMED", sourceTxHash: TX }) },
  argTypes: { funding: { control: false } },
} satisfies Meta<typeof FundingProgress>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WarnsAgainstSendingTwice: Story = {
  name: "Warns against sending twice",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText(/Do not send it again/)).toBeVisible()); },
};
export const Created: Story = { args: { funding: funding({ state: "CREATED" }) } };
export const Ready: Story = { args: { funding: funding() } };
export const Arrived: Story = { args: { funding: funding({ state: "DEST_CONFIRMED", sourceTxHash: TX, destinationTxHash: TX }) } };
export const Credited: Story = { args: { funding: credited() } };
export const CrossChain: Story = { args: { funding: funding({ route: "CCTP", state: "ATTESTED", sourceTxHash: `0x${TX}` }) } };
export const Quarantined: Story = { args: { funding: funding({ state: "DEST_CONFIRMED", flags: ["QUARANTINED"] }) } };
export const ExpiredAfterBurn: Story = { args: { funding: funding({ route: "CCTP", state: "ATTESTING", flags: ["EXPIRED_POST_BURN"] }) } };
export const NotKnown: Story = { args: { funding: funding({ state: "SOURCE_SUBMITTED", flags: ["UNKNOWN"] }) } };
export const RecoveryNeedsAttention: Story = { args: { funding: funding({ state: "DEST_CONFIRMED", recoveryNeedsAttention: true }) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
