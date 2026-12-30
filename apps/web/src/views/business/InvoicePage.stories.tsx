import type { Meta, StoryObj } from "@storybook/react-vite";
import type { InvoiceDto } from "@sync-stellar/invoices/wire";
import { expect, waitFor } from "storybook/test";
import { ago, EVERYTHING, json, never, ok, refused, uuid } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import { business, draft, INVOICE, invoice, payment, signed, TOKEN, type Terms } from "../../../.storybook/invoices.ts";
import { copied, type Reply, type World } from "../../../.storybook/world.ts";
import { InvoiceView } from "./InvoicePage.tsx";

const ONE = /\/v1\/invoices\/[^/]+$/;
const world = (make: () => Promise<InvoiceDto>, of = business()): World => ({ replies: [
  [ONE, async () => json(await make())],
  ok(/\/v1\/businesses\/[^/]+$/, of),
  ok(/\/links$/, { linkId: uuid("4"), token: TOKEN }),
  [/\/signing-payload$/, async () => { const made = await signed(); return json({ descriptor: made.descriptor, digest: made.digest }); }],
] });
const shows = (over: Partial<InvoiceDto> = {}, terms: Terms = {}): World => world(() => invoice(over, terms));

const meta = {
  title: "Business/InvoiceView",
  component: InvoiceView,
  args: { id: INVOICE },
  parameters: { ...view(shows(), 1200), docs: { description: { component: "One invoice for the business: its signed details, checked here, its checkout links and every payment made against it. It is not what a payer sees." } } },
  decorators: [page("business")],
} satisfies Meta<typeof InvoiceView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Draft: Story = { parameters: { world: world(() => draft()) } };
export const BeingPaid: Story = { parameters: { world: shows({ status: "PAYMENT_PENDING" }) } };
export const Paid: Story = { parameters: { world: shows({ status: "PAID", payments: [payment()] }) } };
export const PaidTooLittle: Story = {
  parameters: { world: shows({ payments: [payment({ settles: false, exception: "UNDER", amountAtoms: "100000000" })], openExceptions: 1 }) },
};
export const Expired: Story = { parameters: { world: shows({ status: "EXPIRED" }, { expired: true }) } };
export const Void: Story = { parameters: { world: shows({ status: "VOID", notice: "Money already on its way from another chain may still arrive." }) } };
/** The title was changed after signing: nothing can be done here until it is checked. */
export const TheCheckRefuses: Story = {
  parameters: { world: shows({ title: "Changed after signing" }) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("These invoice details do not match what was signed.")).toBeVisible()); },
};
export const ViewerOnly: Story = { parameters: { world: world(() => invoice(), business({ roles: ["VIEWER"] })) } };
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const Refused: Story = { parameters: { world: { replies: [refused(ONE, "RESOURCE_NOT_FOUND", 404) satisfies Reply] } } };
export const MakeALinkAndCopy: Story = {
  parameters: { world: shows({ links: [{ id: uuid("5"), createdAt: ago(900), revoked: true }] }) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Create checkout link" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Copy link" }));
    await expect(copied[0]).toContain(`#/checkout/${TOKEN}`);
  },
};
