import type { Meta, StoryObj } from "@storybook/react-vite";
import type { InvoiceDto } from "@sync-stellar/invoices/wire";
import { expect, waitFor } from "storybook/test";
import { EVERYTHING, json, never, refused } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { INVOICE, invoice, PAYMENT, payment } from "../../../.storybook/invoices.ts";
import { copied, type World } from "../../../.storybook/world.ts";
import { InvoiceReceipt } from "./InvoiceReceipt.tsx";

const ONE = /\/v1\/invoices\/[^/]+$/;
const world = (over: Partial<InvoiceDto> = {}): World => ({ replies: [[ONE, async () => json(await invoice({ status: "PAID", payments: [payment()], ...over }))]] });

const meta = {
  title: "Business/InvoiceReceipt",
  component: InvoiceReceipt,
  args: { invoiceId: INVOICE, paymentId: PAYMENT },
  parameters: { ...view(world(), 900), docs: { description: { component: "The business's receipt for the one verified payment that paid an invoice. It is not a tax invoice, and none is shown for a payment that did not pay it." } } },
  decorators: [page("business")],
} satisfies Meta<typeof InvoiceReceipt>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const CopiesTheReceiptText: Story = {
  name: "Copies the receipt text",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Copy receipt text" }));
    await expect(copied[0]).toContain("Payment receipt, not a tax invoice.");
  },
};
export const DidNotPayIt: Story = {
  parameters: { world: world({ status: "ISSUED", payments: [payment({ settles: false, exception: "UNDER", amountAtoms: "1" })] }) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("This payment did not pay this invoice.")).toBeVisible()); },
};
export const NoSuchPayment: Story = { args: { paymentId: "99999999-9999-4999-8999-999999999999" } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(ONE, "INTERNAL", 500)] } } };
