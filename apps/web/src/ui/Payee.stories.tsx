import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { paymentOf } from "../../.storybook/payments.ts";
import { Payee } from "./PayParts.tsx";

const meta = {
  title: "Wallet and payments/Payee",
  component: Payee,
  parameters: { docs: { description: { component: "Who is paid: the directory's name, and under it the whole address the money goes to. Never show the name without the address." } } },
  args: { payment: paymentOf() },
} satisfies Meta<typeof Payee>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsTheWholeAddress: Story = {
  name: "Shows the whole address",
  play: async ({ args, canvas }) => { await waitFor(() => expect(canvas.getByText(args.payment.payee.address)).toBeVisible()); },
};
export const NoName: Story = { args: { payment: paymentOf({ payee: { ...paymentOf().payee, name: null } }) } };
