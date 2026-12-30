import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen } from "storybook/test";
import { view, width } from "../../../.storybook/frames.tsx";
import { ok } from "../../../.storybook/example.ts";
import * as made from "../group/money-tab/story-data/world.tsx";
import { AssetWithdrawals } from "./Withdrawals.tsx";

const meta = {
  title: "Groups/Money/Withdrawals",
  component: AssetWithdrawals,
  args: { where: made.where(), list: [made.waiting()], balances: made.balances(), now: made.signed.now, onChanged: fn() },
  parameters: { ...view(made.world(), 480), docs: { description: { component: "Queued withdrawals. Nothing is called paid until the ledger says so." } } },
  decorators: [width(420)],
  beforeEach: () => made.pinned(),
} satisfies Meta<typeof AssetWithdrawals>;

export default meta;
type Story = StoryObj<typeof meta>;
const amounts = (usdc: "PAID" | "WAITING" | "UNKNOWN", xlm: "PAID" | "WAITING" | "UNKNOWN") => [
  { asset: "USDC" as const, status: usdc, atoms: "960000000" }, { asset: "XLM" as const, status: xlm, atoms: xlm === "UNKNOWN" ? null : "2400000000" },
];

export const WaitingForCash: Story = {};
export const Opened: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByText("Details")); await expect(canvas.getByText("Never less than")).toBeVisible(); } };
export const AmountsFixedWhenPaid: Story = {
  args: { list: [made.waiting({ amounts: [{ asset: "USDC", status: "WAITING", atoms: null }, { asset: "XLM", status: "WAITING", atoms: null }] })] },
};
export const PartlyPaid: Story = { args: { list: [made.waiting({ amounts: amounts("PAID", "WAITING") })] } };
export const NotKnown: Story = { args: { list: [made.waiting({ amounts: amounts("PAID", "UNKNOWN") })] } };
export const Expired: Story = { args: { list: [made.waiting({ deadline: new Date(made.signed.now - 1000).toISOString() })] } };
export const NeedsTheMember: Story = { args: { list: [made.waiting({ reason: "MEMBER_UNWIND_NEEDED" })] } };
export const PayerStopped: Story = {
  args: { list: [made.waiting({ reason: "READY_TO_PAY" })] },
  parameters: { world: made.world({ first: [ok(/\/healthz$/, {
    status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" }, feeAccount: "OK",
    services: { withdrawals: "RUNNING", groupWithdrawals: "NOT_RUNNING", otherChainPayments: "RUNNING", invoices: "RUNNING", tasks: "RUNNING", agent: "RUNNING", groupAgent: "RUNNING" },
  })] }) },
};
export const Earlier: Story = {
  args: { list: [made.waiting({ requestId: "b".repeat(64), state: "PAID", reason: null, amounts: amounts("PAID", "PAID"), txHash: "55".repeat(32) })] },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByText("Earlier withdrawals")); },
};
export const CancelledAfterOneCoinWasPaid: Story = {
  args: { list: [made.waiting({ state: "CANCELLED", reason: null, amounts: amounts("PAID", "WAITING") })] },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByText("Earlier withdrawals")); },
};
export const EndNotSeen: Story = { args: { list: [made.waiting({ state: "CLOSED", reason: null })] }, play: async ({ canvas, userEvent }) => {
  await userEvent.click(canvas.getByText("Details"));
  await expect(canvas.getByText("Never less than")).toBeVisible();
  await expect(canvas.queryByText(/^waiting/)).toBeNull();
} };
export const CancellingAfterOneCoinWasPaid: Story = {
  args: { list: [made.waiting({ amounts: amounts("PAID", "WAITING") })] },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Cancel" })); },
};
export const OthersWaiting: Story = { args: { list: [made.waiting({ mine: false }), made.waiting({ requestId: "c".repeat(64), mine: false })] } };
export const VeryLarge: Story = {
  args: { list: [made.waiting({ amounts: [{ asset: "USDC", status: "WAITING", atoms: "170141183460469231731687303715884105727" }, { asset: "XLM", status: "WAITING", atoms: "1" }] })] },
};
export const Cancelling: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    await expect(await screen.findByRole("dialog", { name: "Cancel a withdrawal" })).toBeVisible();
  },
  parameters: { world: made.world({ first: [[/\/cancel$/, () => new Promise<Response>(() => {})]] }) },
};
