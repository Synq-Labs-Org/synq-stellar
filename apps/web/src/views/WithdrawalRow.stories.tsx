import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { ago, contract, SIGNED, TX } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { redemption } from "../../.storybook/vault.ts";
import { WithdrawalRow } from "./Withdrawals.tsx";

const meta = {
  title: "Wallet and payments/WithdrawalRow",
  component: WithdrawalRow,
  parameters: { docs: { description: { component: "One withdrawal: how much, where it stands, why, and what may still be done. A request is not a payout." } } },
  decorators: [width(560)],
  args: { redemption: redemption(), now: Date.now(), onAllow: fn(), onCancel: fn() },
  argTypes: { redemption: { control: false }, now: { control: false } },
} satisfies Meta<typeof WithdrawalRow>;

export default meta;
type Story = StoryObj<typeof meta>;
const of = (over: Parameters<typeof redemption>[0]) => ({ args: { redemption: redemption(over) } });

export const Default: Story = {};
export const CancelsARequest: Story = {
  name: "Cancels a request",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Cancel request" }));
    await expect(args.onCancel).toHaveBeenCalled();
  },
};
export const NeedsYourPermission: Story = {
  ...of({ reason: "MEMBER_SIGNATURE_NEEDED", unwindFrom: contract("P") }),
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Allow with passkey" }));
    await expect(args.onAllow).toHaveBeenCalled();
  },
};
export const ReadyToPay: Story = of({ reason: "READY_TO_PAY", setAsideAtoms: "500000000" });
export const CashHeldForOthers: Story = of({ reason: "CASH_HELD_FOR_OTHER_EXITS" });
export const BelowYourMinimum: Story = of({ reason: "BELOW_MIN_OUT" });
export const PoolNotPriced: Story = of({ reason: "VAULT_UNPRICED", estimatedAtoms: null });
export const OutcomeNotKnown: Story = of({ reason: "TRANSACTION_UNRESOLVED", txHash: TX });
export const LastAttemptFailed: Story = of({ reason: "LAST_ATTEMPT_FAILED" });
export const DeadlinePassed: Story = of({ reason: "EXPIRED", deadline: ago(60) });
export const PayerStopped: Story = { args: { redemption: redemption({ reason: "READY_TO_PAY" }), stopped: true } };
export const Paid: Story = of({ state: "PAID", reason: null, payoutAtoms: "501000000", txHash: TX });
export const Cancelled: Story = of({ state: "CANCELLED", reason: null });
export const Closed: Story = of({ state: "CLOSED", reason: "NOTHING_TO_PAY" });
export const Phone: Story = { args: { now: SIGNED.now }, globals: { viewport: { value: "phone", isRotated: false } } };
