import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { contract, HASH, never, ok, refused, uuid } from "../../.storybook/example.ts";
import { money } from "../../.storybook/money.ts";
import { peopleLive } from "../../.storybook/people.ts";
import { HUGE, paidBy, request } from "../../.storybook/requests.ts";
import { asked } from "../../.storybook/world.ts";
import { ASSET_IDS } from "../lib/requests.ts";
import { RequestCard } from "./RequestCards.tsx";

const DECLINE = /\/decline$/;
const wallets = ok(/\/me\/wallets$/, { linked: [{ id: uuid("1"), address: contract("W").replace(/^C/, "G"), status: "VERIFIED", label: null, createdAt: "2026-12-01T10:00:00.000Z" }] });
const world = { replies: [ok(DECLINE, request({ state: "declined" })), ok(/\/cancel$/, request({ state: "cancelled" })), ok(/\/abandon$/, request()), wallets, ...money()] };

const meta = {
  title: "Wallet and payments/RequestCard",
  component: RequestCard,
  parameters: { world, docs: { description: { component:
    "A request for money, in a chat or on its own page, with what may still be done about it. Paid is said only from the request's state; use ReceiptCard for money that already moved." } } },
  args: { request: request(), people: peopleLive(), onChange: fn() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof RequestCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensPaymentAndClosesItAgain: Story = {
  name: "Opens payment and closes it again",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Pay" }));
    await waitFor(async () => expect(await canvas.findByRole("button", { name: /^Review paying/ })).toBeVisible());
    await userEvent.click(canvas.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(canvas.getByRole("button", { name: "Pay" })).toBeVisible());
  },
};
export const DeclineAsksOnce: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const decline = canvas.getByRole("button", { name: /^Decline the request/ });
    await userEvent.click(decline);
    await expect(canvas.getByRole("button", { name: "Decline it" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect(canvas.getByRole("button", { name: /^Decline the request/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(canvas.getByRole("button", { name: "Decline it" }));
    await waitFor(() => expect(args.onChange).toHaveBeenCalled());
    await expect(asked.filter((a) => DECLINE.test(a.path))).toHaveLength(1);
  },
};
export const DeclineRefused: Story = {
  parameters: { world: { replies: [refused(DECLINE, "REQUEST_NOT_OPEN", 409), ...world.replies] } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Decline the request/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Decline it" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
    await expect(args.onChange).not.toHaveBeenCalled();
  },
};
export const Declining: Story = {
  parameters: { world: { replies: [never(DECLINE), ...world.replies] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Decline the request/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Decline it" }));
    await waitFor(() => expect(canvas.getByRole("button", { name: /^Decline the request/ })).toBeDisabled());
  },
};
export const YouAsked: Story = {
  args: { request: request({ direction: "OUTGOING" }) },
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: /^Cancel request for 42\.5 USDC/ })).toHaveTextContent("Cancel request"); },
};
export const BeingPaid: Story = {
  args: { request: request({ state: "paying", intentId: HASH }) },
  play: async ({ canvas }) => {
    await waitFor(() => expect(canvas.getByText("Still checking")).toBeVisible());
    await expect(canvas.queryByText("Paid")).toBeNull();
  },
};
export const AskedToEndWhilePaying: Story = { args: { request: request({ state: "paying", intentId: HASH, ending: "REQUESTER_CANCELLED" }) } };
export const Paid: Story = { args: { request: request({ state: "paid", payments: [paidBy()] }) } };
export const Declined: Story = { args: { request: request({ state: "declined", ending: "PAYER_DECLINED" }) } };
export const Cancelled: Story = { args: { request: request({ state: "cancelled" }) } };
export const Expired: Story = { args: { request: request({ state: "expired" }) } };
export const NeedsALook: Story = {
  args: { request: request({ state: "attention", payments: [paidBy({ assetId: ASSET_IDS.XLM, amountAtoms: "10000000", toRequester: false })] }) },
};
export const UnknownAsset: Story = { args: { request: request({ assetId: "stellar:other" }) } };
export const LargestAmountAndLongNote: Story = { args: { request: request({ amountAtoms: HUGE, note: "w".repeat(140) }) } };
export const NotAContact: Story = { args: { request: request({ personId: uuid("0") }) } };
export const Offline: Story = { parameters: { world: { ...world, offline: true } } };
export const OnItsOwnPage: Story = { args: { link: false } };
export const Phone: Story = { ...LargestAmountAndLongNote, globals: { viewport: { value: "phone", isRotated: false } } };
