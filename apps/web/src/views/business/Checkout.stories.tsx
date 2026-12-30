import type { Meta, StoryObj } from "@storybook/react-vite";
import type { CheckoutDto } from "@sync-stellar/invoices/wire";
import { expect, waitFor } from "storybook/test";
import { ago, ahead, EVERYTHING, json, never, refused, TX } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { checkout, TOKEN, type Terms } from "../../../.storybook/invoices.ts";
import type { World } from "../../../.storybook/world.ts";
import { forgetCheckoutToken } from "../../lib/invoices.ts";
import { CheckoutPage } from "./Checkout.tsx";

const CHECKOUT = /\/v1\/checkout$/;
const world = (make: () => Promise<CheckoutDto> = () => checkout(), hash = `#/checkout/${TOKEN}`): World => ({ hash, replies: [[CHECKOUT, async () => json(await make())]] });
const shows = (over: Partial<CheckoutDto> = {}, terms: Terms = {}): World => world(() => checkout(over, terms));

const meta = {
  title: "Business/CheckoutPage",
  component: CheckoutPage,
  args: { member: false },
  parameters: { ...view(world(), 1100), docs: { description: { component: "What somebody with a one-time link sees: the signed invoice, checked in their browser, and how to pay it. It is not the business's own view of the invoice." } } },
  // The token is kept in the module's memory, so it is let go before each story.
  beforeEach: () => { forgetCheckoutToken(); },
} satisfies Meta<typeof CheckoutPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const RemovesTheTokenFromTheAddress: Story = {
  name: "Removes the token from the address",
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText("Exact signed details")).toBeVisible());
    await expect(location.hash).toBe("#/checkout");
  },
};
export const NoTokenInTheAddress: Story = { parameters: { world: world(undefined, "#/checkout") } };
export const Reading: Story = { parameters: { world: { hash: `#/checkout/${TOKEN}`, replies: [never(EVERYTHING)] } } };
export const LinkRefused: Story = { parameters: { world: { hash: `#/checkout/${TOKEN}`, replies: [refused(CHECKOUT, "RESOURCE_NOT_FOUND", 404)] } } };
/** The server changed the title after it was signed: nothing can be paid. */
export const TheCheckRefuses: Story = {
  parameters: { world: shows({ title: "Something else" }) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("Do not pay this invoice from here.")).toBeVisible()); },
};
export const SignInRequired: Story = { parameters: { world: shows({ guestCheckout: false }) } };
export const SomebodyIsPaying: Story = { parameters: { world: shows({ status: "PAYMENT_PENDING", heldUntil: ahead(2) }) } };
export const Paid: Story = {
  parameters: { world: world(async () => {
    const made = await checkout({ status: "PAID" });
    return { ...made, receipt: { assetId: made.assetId, amountAtoms: made.amountAtoms, toAddress: made.recipient.address, txHash: TX, ledger: 77, paidAt: ago(3), exception: null } };
  }) },
};
export const Expired: Story = { parameters: { world: shows({ status: "EXPIRED" }, { expired: true }) } };
export const Void: Story = { parameters: { world: shows({ status: "VOID" }) } };
