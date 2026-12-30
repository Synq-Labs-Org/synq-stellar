import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { paymentOf } from "../../.storybook/payments.ts";
import { peopleLive } from "../../.storybook/people.ts";
import { HUGE, receipt } from "../../.storybook/requests.ts";
import { asked, copied } from "../../.storybook/world.ts";
import { ASSET_IDS } from "../lib/requests.ts";
import { WalletActivity } from "./WalletActivity.tsx";

const RECEIPTS = /\/v1\/receipts$/;
const EXPORT = /\/receipts\/export$/;
const both = [receipt(), receipt({ id: "55555555-5555-4555-8555-555555555555", direction: "RECEIVED", amountAtoms: "100000000" })];
const MOVES = /\/v1\/wallet\/group-moves/;
const move = (n: number, over: object = {}) => ({
  id: `0000000${n}-0000-4000-8000-000000000000`, direction: "IN", groupId: "11111111-1111-4111-8111-111111111111", groupName: "Lisbon trip fund",
  amounts: [{ assetId: ASSET_IDS.USDC, atoms: "500000000" }], txHash: "55".repeat(32), at: `2026-12-2${n}T10:00:00.000Z`, ...over,
});
const moves = [move(3), move(2, { direction: "OUT" }), move(1, { amounts: null })];
const world = { replies: [ok(MOVES, { moves: [], next: null }), ok(RECEIPTS, { receipts: both }), [EXPORT, () => new Response("a,b\n", { headers: { "content-type": "text/csv" } })] as const] };

const meta = {
  title: "Wallet and payments/WalletActivity",
  component: WalletActivity,
  parameters: { world, docs: { description: { component:
    "One list of what happened to the member's own money. Paid is said only where a receipt matches; payments still under way are shown above it, not here." } } },
  decorators: [width(560)],
  args: { people: peopleLive(), payments: [paymentOf({ state: "CANCELLED", closed: true })], held: new Set<string>() },
  argTypes: { people: { control: false }, held: { control: false } },
} satisfies Meta<typeof WalletActivity>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const CopiesATransactionAndFilters: Story = {
  name: "Copies a transaction and filters",
  play: async ({ canvas, userEvent }) => {
    const row = await canvas.findByRole("button", { name: /You paid/ });
    await userEvent.click(row);
    await userEvent.click(canvas.getByRole("button", { name: "Copy transaction" }));
    await waitFor(() => expect(copied).toHaveLength(1));
    await userEvent.click(canvas.getByRole("button", { name: "In" }));
    await expect(canvas.queryByRole("button", { name: /You paid/ })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Save receipts as a spreadsheet file" }));
    await waitFor(() => expect(canvas.getByRole("button", { name: "Save CSV" })).toBeVisible());
  },
};
export const SavingRefused: Story = {
  parameters: { world: { replies: [ok(MOVES, { moves: [], next: null }), ok(RECEIPTS, { receipts: both }), refused(EXPORT, "EXPORT_TOO_LARGE", 413)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Save receipts as a spreadsheet file" }));
    await userEvent.click(canvas.getByRole("button", { name: "Save CSV" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
    await expect(asked.filter((a) => EXPORT.test(a.path))).toHaveLength(1);
  },
};
export const Reading: Story = { parameters: { world: { replies: [never(RECEIPTS), never(MOVES)] } }, args: { payments: [] } };
export const ReceiptsNotRead: Story = { parameters: { world: { replies: [ok(MOVES, { moves: [], next: null }), refused(RECEIPTS, "INTERNAL", 500)] } } };
export const NothingYet: Story = { parameters: { world: { replies: [ok(MOVES, { moves: [], next: null }), ok(RECEIPTS, { receipts: [] })] } }, args: { payments: [] } };
export const LargestAmount: Story = { parameters: { world: { replies: [ok(MOVES, { moves: [], next: null }), ok(RECEIPTS, { receipts: [receipt({ amountAtoms: HUGE, personId: null })] })] } } };
/** Money taken from a group and put into one, one of them with a figure that could not be read. */
export const GroupMoney: Story = {
  parameters: { world: { replies: [ok(RECEIPTS, { receipts: both }), ok(MOVES, { moves, next: null })] } },
  play: async ({ canvas }) => {
    await expect((await canvas.findAllByText("Lisbon trip fund")).length).toBe(3);
    await expect(canvas.getByText("Not known")).toBeVisible();
  },
};
export const OlderGroupMoney: Story = {
  parameters: { world: { replies: [ok(RECEIPTS, { receipts: [] }), ok(MOVES, { moves, next: "00000001-0000-4000-8000-000000000000" })] } },
  args: { payments: [] },
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Older group money" })).toBeVisible(); },
};
export const GroupMoneyNotRead: Story = { parameters: { world: { replies: [ok(RECEIPTS, { receipts: both }), refused(MOVES, "INTERNAL", 500)] } } };
export const Phone: Story = { ...LargestAmount, globals: { viewport: { value: "phone", isRotated: false } } };
