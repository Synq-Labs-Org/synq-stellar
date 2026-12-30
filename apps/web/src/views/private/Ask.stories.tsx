import type { Meta, StoryObj } from "@storybook/react-vite";
import type { BillDto } from "@sync-stellar/schemas";
import { expect, screen, userEvent } from "storybook/test";
import { exampleOn, exampleSnapshots, examplePrivate } from "../../lib/private/examples.ts";
import { AskBill, AskCardView, PrivatePaySheet, PrivatePayView, type AskActions, type Words } from "./AskCard.tsx";
import { AskForm, AskSheet } from "./AskSheet.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { PrivateContext } from "./context.ts";
import "../split/split.css";

const nothing = () => {};
const actions: AskActions = { pay: nothing, decline: nothing, withdraw: nothing, lookAgain: nothing, prove: nothing };
const words: Words = { atoms: 250_000_000n, asset: 1, title: "Concert tickets" };
const card = (over: Partial<Parameters<typeof AskCardView>[0]>) =>
  <AskCardView mine={false} name="Maya" state="waiting" words={words} twice={null} checking={false} sentAt={null} canProve={false} busy={false} actions={actions} {...over} />;
const pay = (stage: Parameters<typeof PrivatePayView>[0]["stage"], why = "") => (
  <Sheet title="Pay privately" onClose={nothing}>
    <PrivatePayView name="Maya" words={words} balance={stage === "short" ? 120_000_000n : 2_400_000_000n} stage={stage} why={why} onPay={nothing} onCheck={nothing} onClose={nothing} />
  </Sheet>
);
const bill: BillDto = {
  id: "b", creatorId: "maya", direction: "I_OWE", private: true, groupId: null, chatId: "c", afterSeq: "0", createdAt: "2026-12-30T10:00:00.000Z",
  assetId: null, totalAtoms: null, ownAtoms: null, title: null,
  parts: [{ id: "p", personId: "me", label: null, amountAtoms: null, state: "waiting", requestId: null, mine: true, sealed: "x".repeat(60), linkExpiresAt: null, remindedAt: null, paidAt: null, txHash: null, expiresAt: null }],
} as BillDto;

const meta = {
  title: "Private money/Ask",
  component: AskForm,
  subcomponents: { AskSheet, AskCardView, PrivatePayView, PrivatePaySheet, AskBill },
  args: { name: "Ben", state: "ready", onAsk: nothing, onPublic: nothing },
  render: (args) => <Sheet title={`Ask ${args.name}`} onClose={nothing}><AskForm {...args} /></Sheet>,
  parameters: { layout: "padded" },
} satisfies Meta<typeof AskForm>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ask: Story = {
  play: async () => {
    await expect(screen.getByRole("button", { name: "Ask privately" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Amount in XLM"), "25");
    await userEvent.type(screen.getByLabelText("What for"), "Tickets");
    await expect(screen.getByRole("button", { name: "Ask privately" })).toBeEnabled();
    await expect(screen.getByText(/can work out which payment/)).toBeVisible();
  },
};
export const Sealing: Story = { args: { state: "sealing" } };
export const AskFailed: Story = { args: { state: "failed" } };
export const TheyHaveNotTurnedItOn: Story = { args: { state: "off" } };
export const AskPanel: Story = { render: () => <AskSheet personId="ben" name="Ben" ask={async () => null} onClose={nothing} onSent={nothing} /> };

export const Asked: Story = { render: () => card({ mine: true, name: "Ben" }) };
export const AsksYou: Story = { render: () => card({}) };
export const PayingSwitchedOff: Story = { render: () => card({ off: true }) };
export const CannotRead: Story = { render: () => card({ words: null }) };
export const Looking: Story = { render: () => card({ mine: true, name: "Ben", state: "sent", checking: true }) };
export const NotFoundYet: Story = { render: () => card({ mine: true, name: "Ben", state: "sent" }) };
export const Received: Story = { render: () => card({ mine: true, name: "Ben", state: "paid", canProve: true }) };
export const YouSent: Story = { render: () => card({ state: "sent", sentAt: "2026-12-30T08:42:00.000Z", canProve: true }) };
export const SaidNo: Story = { render: () => card({ mine: true, name: "Ben", state: "declined" }) };
export const Withdrawn: Story = { render: () => card({ state: "cancelled" }) };
export const PaidTwice: Story = {
  render: () => card({ state: "attention", twice: "This was paid twice. Both payments reached Maya. Ask Maya to send one back: in your chat with Maya, ask privately for the same amount." }),
};

export const PayReview: Story = { render: () => pay("review") };
export const PayShort: Story = { render: () => pay("short") };
export const PayProving: Story = { render: () => pay("proving") };
export const PaySending: Story = { render: () => pay("sending") };
export const PaySent: Story = { render: () => pay("sent") };
export const PayFailed: Story = { render: () => pay("failed") };
export const PayUnsure: Story = { render: () => pay("unsure") };
export const PayWithMoneyOff: Story = {
  render: () => <PrivateContext.Provider value={examplePrivate(exampleSnapshots.off)}><PrivatePaySheet billId="b" partId="p" name="Maya" words={words} onClose={nothing} /></PrivateContext.Provider>,
};
export const CardWithMoneyOff: Story = {
  render: () => <PrivateContext.Provider value={examplePrivate(exampleSnapshots.off)}><AskBill bill={bill} me="me" nameOf={() => "Maya"} onChange={nothing} /></PrivateContext.Provider>,
};
export const CardOn: Story = {
  render: () => <PrivateContext.Provider value={examplePrivate(exampleOn)}><AskBill bill={bill} me="me" nameOf={() => "Maya"} onChange={nothing} /></PrivateContext.Provider>,
};
