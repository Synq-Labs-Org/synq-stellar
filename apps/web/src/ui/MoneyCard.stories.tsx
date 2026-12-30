import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ChatEvent } from "@sync-stellar/schemas";
import { expect, waitFor } from "storybook/test";
import { ago, HASH, NAMES, RAVI, TX } from "../../.storybook/example.ts";
import { chatEventFor } from "../../test/app-fixtures.ts";
import { MoneyCard } from "./MoneyCard.tsx";

const event = (kind: string, payload: object): ChatEvent => ({ ...chatEventFor("1", payload, kind), occurredAt: ago(30) });
const funding = (state: string, amountAtoms: string | null = "2500000000") => event("FUNDING_STATE", { intentId: HASH, memberId: RAVI, state, amountAtoms });
const redeem = (state: string, amountAtoms: string | null = "500000000") => event("REDEEM_STATE", { requestId: "7", memberId: RAVI, state, amountAtoms, txHash: TX });
const credited = event("SHARES_CREDITED", { intentId: HASH, memberId: RAVI, amountAtoms: "5000000000", shares: "5000000000", txHash: TX });

const meta = {
  title: "Wallet and payments/MoneyCard",
  component: MoneyCard,
  parameters: { docs: { description: { component:
    "A card in a group's chat for something that happened to money, shown only from what the server read from a chain. Do not use it for a proposal or a message." } } },
  decorators: [(Story) => <ul><Story /></ul>],
  args: { event: credited, names: (id: string) => NAMES.get(id) ?? "A former member" },
  argTypes: { event: { control: false }, names: { control: false } },
} satisfies Meta<typeof MoneyCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysTheDepositWasCredited: Story = {
  name: "Says the deposit was credited",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Deposit credited")).toBeVisible()); },
};
export const DepositOnItsWay: Story = { args: { event: funding("SOURCE_CONFIRMED") } };
export const DepositArrived: Story = { args: { event: funding("DEST_CONFIRMED", null) } };
export const DepositReturned: Story = { args: { event: funding("RETURNED") } };
export const WithdrawalRequested: Story = { args: { event: redeem("REQUESTED") } };
export const SetAside: Story = { args: { event: redeem("SET_ASIDE", null) } };
export const Paid: Story = { args: { event: redeem("PAID") } };
export const Cancelled: Story = { args: { event: redeem("CANCELLED") } };
export const Closed: Story = { args: { event: redeem("CLOSED") } };
export const FormerMember: Story = { args: { names: () => "A former member" } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
