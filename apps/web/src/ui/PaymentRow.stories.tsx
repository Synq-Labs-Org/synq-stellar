import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { LONG_NAME } from "../../.storybook/example.ts";
import { paymentOf } from "../../.storybook/payments.ts";
import { PaymentRow } from "./PayParts.tsx";

const meta = {
  title: "Wallet and payments/PaymentRow",
  component: PaymentRow,
  parameters: { docs: { description: { component: "One payment in a list, leading to its own page. It must stand inside a list; do not use it as a receipt." } } },
  decorators: [(Story) => <ul><Story /></ul>],
  args: { payment: paymentOf({ state: "UNKNOWN" }), unproven: null },
} satisfies Meta<typeof PaymentRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensThePayment: Story = {
  name: "Opens the payment",
  play: async ({ args, canvas }) => { await expect(canvas.getByRole("link")).toHaveAttribute("href", `#/wallet/payments/${args.payment.id}`); },
};
export const Confirmed: Story = { args: { payment: paymentOf({ state: "CONFIRMED", closed: true }) } };
export const GroupDeposit: Story = { args: { payment: paymentOf({ state: "SUBMITTED" }, "deposit") } };
export const NoName: Story = { args: { payment: paymentOf({ payee: { ...paymentOf().payee, name: null } }) } };
export const LongNameAndAmount: Story = { args: { payment: paymentOf({ amountAtoms: "170141183460469231731687303715884105727", payee: { ...paymentOf().payee, name: LONG_NAME } }) } };
export const Phone: Story = { ...LongNameAndAmount, globals: { viewport: { value: "phone", isRotated: false } } };
