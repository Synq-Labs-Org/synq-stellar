import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ahead, ago } from "../../.storybook/example.ts";
import { paymentOf } from "../../.storybook/payments.ts";
import { PaymentState } from "./PayParts.tsx";

const meta = {
  title: "Wallet and payments/PaymentState",
  component: PaymentState,
  parameters: { docs: { description: { component:
    "What a payment may be said to be. Confirmed only with a matching receipt; anything a signature could still carry out reads May still go through." } } },
  args: { payment: paymentOf({ state: "SUBMITTED", expiresAt: ahead(2) }), unproven: null },
  argTypes: { unproven: { control: "inline-radio", options: [null, "missing", "differs"] } },
} satisfies Meta<typeof PaymentState>;

export default meta;
type Story = StoryObj<typeof meta>;
const state = (s: Parameters<typeof paymentOf>[0]) => ({ args: { payment: paymentOf(s) } });

export const Default: Story = {};
export const NotApproved: Story = state({ state: "QUOTED" });
export const ApprovedNotSent: Story = state({ state: "SIGNED", expiresAt: ahead(5) });
export const Confirmed: Story = state({ state: "CONFIRMED", closed: true });
export const ReceiptNotHereYet: Story = {
  args: { payment: paymentOf({ state: "CONFIRMED", closed: true }), unproven: "missing" },
  play: async ({ canvas }) => { await expect(canvas.queryByText("Confirmed")).toBeNull(); },
};
export const ReceiptDoesNotMatch: Story = { args: { payment: paymentOf({ state: "CONFIRMED", closed: true }), unproven: "differs" } };
export const MayStillGoThrough: Story = {
  ...state({ state: "UNKNOWN", expiresAt: ago(3) }),
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText("May still go through")).toBeVisible());
    await expect(canvas.queryByText("Failed")).toBeNull();
  },
};
export const Failed: Story = state({ state: "FAILED", closed: true });
export const Cancelled: Story = state({ state: "CANCELLED", closed: true });
export const Expired: Story = state({ state: "EXPIRED", closed: true });
