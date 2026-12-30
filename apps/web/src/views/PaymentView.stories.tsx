import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { paymentOf, paymentWorld, signedPayment, startedHere } from "../../.storybook/payments.ts";
import { asked } from "../../.storybook/world.ts";
import type { PaymentDto } from "@sync-stellar/schemas";
import { PaymentView } from "./Payment.tsx";

const id = signedPayment().payment.id;
const ONE = /\/payment-intents\/[0-9a-f]+$/;
const CANCEL = /\/cancel$/;
const reading = (over: Partial<PaymentDto>, receipts: unknown[] = []) => {
  const world = paymentWorld();
  return { ...world, replies: [ok(ONE, paymentOf(over)), ok(CANCEL, paymentOf({ state: "CANCELLED" })), ok(/\/v1\/receipts$/, { receipts }), ...world.replies!] };
};

const meta = {
  title: "Wallet and payments/PaymentView",
  component: PaymentView,
  parameters: { ...view(reading({ state: "SUBMITTED", next: [] }), 900), docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
    "One payment's page, driven by what the server says may be done next. It is done only when it reads Confirmed and the receipt matches." } } },
  beforeEach: startedHere(),
  args: { id },
} satisfies Meta<typeof PaymentView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsThePayment: Story = {
  name: "Shows the payment",
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("heading", { name: "Payment" })).toBeVisible()); },
};
export const Reading: Story = { parameters: { world: { replies: [never(ONE)] } } };
export const NotRead: Story = {
  parameters: { world: { replies: [refused(ONE, "RESOURCE_NOT_FOUND", 404)] } },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("button", { name: "Try again" })).toBeVisible()); },
};
/** Not approved yet: the page is the review. */
export const ToApprove: Story = { parameters: { world: reading({}) } };
export const ApprovedNotSent: Story = { parameters: { world: reading({ state: "SIGNED", next: ["SUBMIT"] }) } };
export const Cancel: Story = {
  parameters: { world: reading({ state: "QUOTED", next: ["CANCEL", "QUOTE"] }) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Cancel this payment" }));
    await waitFor(() => expect(asked.filter((a) => CANCEL.test(a.path))).toHaveLength(1));
  },
};
export const ConfirmedReceiptNotHereYet: Story = {
  parameters: { world: reading({ state: "CONFIRMED", closed: true, next: [] }) },
  play: async ({ canvas }) => { await canvas.findByRole("heading", { name: "Payment" }); await expect(canvas.queryByRole("heading", { name: "Receipt" })).toBeNull(); },
};
export const NotKnown: Story = { parameters: { world: reading({ state: "UNKNOWN", next: [] }) } };
export const Failed: Story = { parameters: { world: reading({ state: "FAILED", closed: true, next: [], reason: "TX_FAILED" }) } };
export const TheFeeRose: Story = { parameters: { world: reading({ state: "CANCELLED", closed: true, next: [], reason: "FEE_ROSE" }) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
