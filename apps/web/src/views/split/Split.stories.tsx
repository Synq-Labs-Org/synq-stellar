import type { Meta, StoryObj } from "@storybook/react-vite";
import type { LinkTerms } from "@sync-stellar/schemas";
import { expect, screen, userEvent } from "storybook/test";
import { billCard, usable } from "../../lib/splits.ts";
import type { BillDto, BillPartDto } from "@sync-stellar/schemas";
import { ASSET_IDS } from "../../lib/requests.ts";
import { BillCardView, type BillActions } from "./BillCard.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { useBills } from "./Bills.tsx";
import { GuestPay, GuestView } from "./GuestPay.tsx";
import { CardTotal, Letter, OrbFigure, Rows, Status, Toggle } from "./parts.tsx";
import { PayingState, PaySheet } from "./PaySheet.tsx";
import { SplitSheet } from "./SplitSheet.tsx";

const ONE = 10_000_000n;
const people = [{ userId: "ben", name: "Ben (made up)" }, { userId: "leo", name: "Leo (made up)" }];
const nothing = () => {};
const actions: BillActions = { remind: nothing, copyLink: nothing, paidOutside: nothing, takeBack: nothing, pay: nothing, decline: nothing };

const part = (over: Partial<BillPartDto>): BillPartDto => ({
  id: "p", personId: "ben", label: null, amountAtoms: String(2n * ONE), state: "waiting", requestId: "r", mine: false, sealed: null, linkExpiresAt: null,
  remindedAt: null, paidAt: null, txHash: null, expiresAt: null, ...over,
} as BillPartDto);
const bill = (parts: BillPartDto[]): BillDto => ({
  id: "b", creatorId: "maya", direction: "OWED_TO_ME", private: false, groupId: "g", chatId: null, afterSeq: "0", createdAt: "2026-12-28T10:00:00.000Z",
  assetId: ASSET_IDS.XLM, totalAtoms: String(8n * ONE), ownAtoms: String(2n * ONE), title: "Dinner at Zé's", parts,
} as BillDto);
const name = (id: string) => ({ maya: "Maya", ben: "Ben", leo: "Leo" })[id] ?? id;
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const waiting = [part({ state: "paid", paidAt: "2026-12-30T08:50:00.000Z" }), part({ id: "q", personId: "leo" }), part({ id: "n", personId: null, label: "Noor" })];
const allPaid = [part({ state: "paid", paidAt: "2026-12-30T08:50:00.000Z" }), part({ id: "q", personId: "leo", state: "paid_outside" }),
  part({ id: "n", personId: null, label: "Noor", state: "paid", paidAt: "2026-12-30T10:32:00.000Z" })];

const card = (parts: BillPartDto[], viewer: string, extra: Partial<Parameters<typeof BillCardView>[0]> = {}) =>
  <BillCardView card={billCard(bill(parts), viewer, name, NOW)} coin="XLM" actions={actions} {...extra} />;

const terms: LinkTerms = {
  version: 1, networkId: "0".repeat(64), partId: "b0000000-0000-4000-8000-000000000000", assetId: ASSET_IDS.XLM, amountAtoms: String(2n * ONE),
  to: `C${"D2C".padEnd(55, "A")}`, reference: "1".repeat(64), title: "Dinner at Zé's", askedBy: { name: "Maya", username: null }, expiresAt: "2027-01-06T00:00:00.000Z",
};
const guest = (stage: Parameters<typeof GuestView>[0]["stage"], withTerms = true) =>
  <GuestView terms={withTerms ? terms : null} stage={stage} onPay={nothing} onCancel={nothing} onCheck={nothing} />;

const meta = {
  title: "Split a bill",
  component: SplitSheet,
  subcomponents: { BillCardView, PaySheet, PayingState, GuestView, GuestPay, Rows, OrbFigure, CardTotal, Status, Toggle, Letter },
  args: { context: { kind: "group" as const, groupId: "g" }, people, onSend: async (): Promise<void> => {}, onClose: nothing },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof SplitSheet>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Total: Story = { args: { start: { total: "96", title: "Dinner at Zé's" } } };
export const Equal: Story = {
  args: { start: { step: "who", total: "96", title: "Dinner at Zé's" } },
  play: async () => {
    await userEvent.type(screen.getByLabelText("Name of somebody without an account"), "Noor{Enter}");
    await expect(screen.getByText("24 each")).toBeVisible();
    await expect(screen.getByRole("button", { name: "Send the bill" })).toBeEnabled();
  },
};
export const OwnAmountsShort: Story = {
  args: { start: { step: "who", total: "96", title: "Dinner", mode: "own" } },
  play: async () => {
    await userEvent.type(screen.getByLabelText("Ben (made up)'s part"), "40");
    await expect(screen.getByText("56 left")).toBeVisible();
    await expect(screen.getByRole("button", { name: "Send the bill" })).toBeDisabled();
  },
};
export const Sending: Story = {
  args: { start: { step: "who", total: "96", title: "Dinner" }, onSend: () => new Promise<void>(() => {}) },
  play: async () => {
    await userEvent.click(screen.getByRole("button", { name: "Send the bill" }));
    await expect(screen.getByText("Sending the bill.")).toBeVisible();
  },
};
export const NoAnswer: Story = {
  args: { start: { step: "who", total: "96", title: "Dinner" }, onSend: async () => { throw new Error("no answer"); } },
  play: async () => {
    await userEvent.click(screen.getByRole("button", { name: "Send the bill" }));
    await expect(await screen.findByText(/don't know yet/)).toBeVisible();
  },
};

export const CardWaiting: Story = { render: () => card(waiting, "maya") };
export const CardAllPaid: Story = { render: () => card(allPaid, "maya") };
export const CardWithLink: Story = {
  render: () => card(waiting, "maya", { link: { partId: "n", url: "http://localhost/#/pay/example", copied: true } }),
};
export const CardRefused: Story = { render: () => card(waiting, "maya", { problem: "A payment of it is on its way, so it can't be changed now." }) };
export const TheirCard: Story = { render: () => card([part({ mine: true }), part({ id: "q", personId: "leo", state: "paid" })], "ben") };
export const TheirCardPayingOff: Story = { render: () => <BillCardView card={usable(billCard(bill([part({ mine: true })]), "ben", name, NOW), { split: false, link: false, ask: false, pay: false })} coin="XLM" actions={actions} /> };
export const TheirCardPaid: Story = { render: () => card([part({ mine: true, state: "paid", paidAt: "2026-12-30T09:01:00.000Z" })], "ben") };
const answer = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });
const said: [string, string][] = [["1", "Who paid dinner?"], ["2", "Me. I'll split it."]];
function Talk() {
  const bills = useBills({ place: { groupId: "g" }, me: "maya", people });
  return <ol className="messages">{bills.weave(said, ([seq]) => seq, ([seq, text]) => <li key={seq}>{text}</li>)}{bills.starts}</ol>;
}
export const ChatBills: Story = {
  render: () => <Talk />,
  parameters: { world: { replies: [
    [/\/v1\/groups\/g\/bills$/, answer(200, { bills: [], can: { split: true, link: true, ask: true, pay: true } })],
    [/\/v1\/account$/, answer(503, { error: { code: "CAPABILITY_UNAVAILABLE", requestId: "example" } })],
  ] } },
  play: async () => { await expect(await screen.findByRole("button", { name: "Split a bill" })).toBeVisible(); },
};

let read = 0;
const onceThenNot = () => {
  if (read++) return new Response(null, { status: 503 });
  return answer(200, { bills: [bill(waiting)], can: { split: true, link: true, ask: true, pay: true } })();
};
// The cards already read stay, with a line saying the bills can't be read now.
export const ChatBillsUnreadable: Story = {
  render: () => <Talk />,
  parameters: { world: { replies: [
    [/\/v1\/groups\/g\/bills$/, onceThenNot],
    [/\/v1\/account$/, answer(503, { error: { code: "CAPABILITY_UNAVAILABLE", requestId: "example" } })],
  ] } },
  play: async () => { await expect(await screen.findByText(/could not be read just now/, {}, { timeout: 12_000 })).toBeVisible(); },
};

export const Pay: Story = {
  render: () => <PaySheet target={{ requestId: "r", assetId: ASSET_IDS.XLM, amount: 2n * ONE, personId: "maya", name: "Maya", title: "Dinner at Zé's" }} onClose={nothing} />,
};
const paying = (outcome: "pending" | "confirmed" | "failed" | "unsure") =>
  <Sheet title="Pay" onClose={nothing}><PayingState outcome={outcome} onAgain={nothing} onClose={nothing} /></Sheet>;
export const PayPending: Story = { render: () => paying("pending") };
export const PayFailed: Story = { render: () => paying("failed") };
export const PayUnsure: Story = { render: () => paying("unsure") };
export const PayConfirmed: Story = { render: () => paying("confirmed") };

export const LinkOpen: Story = { render: () => guest({ at: "open" }) };
export const LinkHeld: Story = { render: () => guest({ at: "open", problem: "Somebody is paying this right now. If it isn't you, try again in a few minutes." }) };
export const LinkWallet: Story = { render: () => guest({ at: "wallet" }) };
export const LinkSending: Story = { render: () => guest({ at: "sending" }) };
export const LinkUnsure: Story = { render: () => guest({ at: "unsure" }) };
export const LinkFailed: Story = { render: () => guest({ at: "failed", problem: "It didn't go through. Your money didn't move." }) };
export const LinkPaid: Story = { render: () => guest({ at: "paid", txHash: "a".repeat(64), paidAt: "2026-12-30T10:32:00.000Z" }) };
export const LinkEnded: Story = { render: () => guest({ at: "ended" }) };
export const LinkGone: Story = { render: () => guest({ at: "gone" }, false) };
export const LinkOff: Story = { render: () => guest({ at: "off" }, false) };
export const LinkBad: Story = { render: () => guest({ at: "bad" }, false) };
export const LinkUnread: Story = { render: () => guest({ at: "unsure" }, false) };
export const LinkWithoutOne: Story = { render: () => <GuestPay /> };

export const Pieces: Story = {
  render: () => (
    <div style={{ maxWidth: 360, padding: 20 }} className="split-stack">
      <Letter name="Noor" />
      <Toggle label="How to split" value="a" options={[["a", "Equal"], ["b", "Own amounts"]]} onChange={nothing} />
      <OrbFigure amount="24" unit="XLM" />
      <CardTotal amount="96" coin="USDC" />
      <Rows items={[["For", "Dinner"]]} />
      <Status>Waiting.</Status>
      <Status tone="warn">It wasn't sent.</Status>
      <Status tone="good">Paid.</Status>
    </div>
  ),
};
export const OnPhone: Story = { ...Equal, globals: { viewport: { value: "phone", isRotated: false } } };
