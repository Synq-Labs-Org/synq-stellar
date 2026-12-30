import type { Meta, StoryObj } from "@storybook/react-vite";
import { json } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { checkout, TOKEN } from "../../../.storybook/invoices.ts";
import { forgetCheckoutToken } from "../../lib/invoices.ts";
import { GuestCheckout } from "./Checkout.tsx";

const meta = {
  title: "Business/GuestCheckout",
  component: GuestCheckout,
  parameters: { ...view({ hash: `#/checkout/${TOKEN}`, replies: [[/\/v1\/checkout$/, async () => json(await checkout())]] }, 1100),
    docs: { description: { component: "The checkout for somebody who is not signed in: no account and none of the app's navigation. Signed-in members get the checkout inside the app." } } },
  beforeEach: () => { forgetCheckoutToken(); },
} satisfies Meta<typeof GuestCheckout>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
