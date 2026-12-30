import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, RAVI, refused, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { money } from "../../.storybook/money.ts";
import { emptyPeople, peopleLive, person, ravi } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { amountFilled, gone, payment, personFilled, REF } from "../../test/draft-fixtures.ts";
import { Send } from "./Send.tsx";

const BALANCES = /\/v1\/me\/balances$/;
const INTENTS = /\/payment-intents$/;
const FIND = /\/people\/find$/;
const lost = [INTENTS, () => Promise.reject(new TypeError("Failed to fetch"))] as const;
const world = { replies: [lost, ...money()] };

const meta = {
  title: "Wallet and payments/Send",
  component: Send,
  parameters: { ...view(world, 760), docs: { story: { inline: false, iframeHeight: 760 }, description: { component:
    "Sending in two steps: how much, then to whom. Nothing is approved here; the exact fee and the approval are on the payment's own page." } } },
  args: { people: peopleLive(), toUser: null },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof Send>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const amount = async ({ canvas, userEvent }: Play, value: string) => {
  await userEvent.type(canvas.getByRole("textbox", { name: "Amount" }), value);
  await userEvent.click(canvas.getByRole("button", { name: /^(Continue|Review)$/ }));
};

export const Default: Story = {};
export const KeepsTheAmountWhenGoingBack: Story = {
  name: "Keeps the amount when going back",
  play: async (play) => {
    await amount(play, "5");
    await expect(await play.canvas.findByRole("heading", { name: "To who?" })).toHaveFocus();
    await play.userEvent.click(play.canvas.getByRole("button", { name: "Back" }));
    await expect(play.canvas.getByRole("textbox", { name: "Amount" })).toHaveValue("5");
  },
};
/** The answer was lost: pressing the same person again uses the same key, so it cannot be paid twice. */
export const RepeatUsesTheSameKey: Story = {
  play: async (play) => {
    await amount(play, "5");
    const to = await play.canvas.findByRole("button", { name: /Ravi Example/ });
    const sent = () => asked.filter((a) => a.method === "POST" && INTENTS.test(a.path));
    await play.userEvent.click(to);
    await waitFor(async () => expect(await play.canvas.findByRole("alert")).toBeVisible());
    await play.userEvent.click(to);
    await waitFor(() => expect(sent()).toHaveLength(2));
    await expect(sent()[1]!.key).toBe(sent()[0]!.key);
  },
};
export const MoreThanYouHold: Story = {
  play: async (play) => {
    await waitFor(() => expect(play.canvas.getByText(/You have/)).toBeVisible());
    await amount(play, "900000");
    await expect(play.canvas.getByRole("alert")).toHaveTextContent("more than");
  },
};
export const NotAContact: Story = {
  parameters: { world: { replies: [ok(FIND, { person: person(uuid("d"), "asha", "Asha Example") }), ...money()] } },
  play: async (play) => {
    await amount(play, "5");
    await play.userEvent.type(await play.canvas.findByRole("textbox", { name: /Or a Stellar address/ }), "@asha{Enter}");
    await expect(await play.canvas.findByRole("alert")).toHaveTextContent("contact");
  },
};
export const BadAddress: Story = {
  play: async (play) => {
    await amount(play, "5");
    await play.userEvent.type(await play.canvas.findByRole("textbox", { name: /Or a Stellar address/ }), "GABCDEFGHIJKLMNOPQRSTUVWX{Enter}");
    await expect(play.canvas.getByRole("alert")).toHaveTextContent("56 characters");
  },
};
const onlyXlm = ok(BALANCES, { networkId: "ab".repeat(32), account: { address: `C${"A".repeat(55)}`, deployed: true, balances: [{ asset: "XLM", atoms: "1000000000" }, { asset: "USDC", atoms: "0" }] }, wallets: [] });
export const StartsOnTheOnlyCoinHeld: Story = {
  parameters: { world: { replies: [onlyXlm, ...world.replies] } },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("radio", { name: "XLM" })).toBeChecked()); },
};
export const ForOneContact: Story = { args: { toUser: ravi.userId } };
export const NoContacts: Story = { args: { people: peopleLive(emptyPeople) }, play: async (play) => { await amount(play, "5"); } };
export const BalancesNotRead: Story = { parameters: { world: { replies: [refused(BALANCES, "INTERNAL", 500)] } } };
export const BalancesLoading: Story = { parameters: { world: { replies: [never(BALANCES)] } } };
export const Unavailable: Story = { parameters: { world: { replies: [refused(BALANCES, "CAPABILITY_UNAVAILABLE", 503)] } } };
export const Offline: Story = { parameters: { world: { ...world, offline: true } }, args: { toUser: ravi.userId } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };

/* Opened from a card: the address holds a reference, and the server says what was written. */
const DRAFT = /\/assistant\/drafts\//;
const fromCard = (draft: Parameters<typeof ok>[1] | null, reply = ok(DRAFT, draft)) =>
  ({ world: { hash: `#/wallet/send?draft=${REF}`, replies: [reply, ...world.replies] } });
const to = personFilled(RAVI, "ravi");

export const FilledFromACard: Story = { parameters: fromCard(payment(to)) };
export const FilledForSomebodyPaidBefore: Story = { parameters: fromCard(payment(personFilled(RAVI, "ravi", { lastPaidAt: "2026-12-12T10:00:00.000Z" }))) };
export const FilledInPart: Story = {
  parameters: fromCard(payment({ filled: false, why: "SEVERAL", sentence: "Two people are named. Choose the one you mean." }, { coin: { filled: false, why: "NOT_NAMED", sentence: "No coin is named. Choose it." } })),
};
export const FilledWithMoreThanYouHold: Story = { parameters: fromCard(payment(to, { amount: amountFilled("9000000000", "900") })) };
/* A reference of its own: a read that never ends stays joined by anybody asking for the same one. */
export const ReadingTheCard: Story = { parameters: { world: { hash: `#/wallet/send?draft=${uuid("1")}`, replies: [never(DRAFT), ...world.replies] } } };
export const CardAlreadyUsed: Story = { parameters: fromCard(gone("PAYMENT", null, "This has been used. Ask again for a new one.")) };
export const CardCannotBeRead: Story = { parameters: fromCard(null, refused(DRAFT, "INTERNAL", 500)) };
/** With no payments on the server, euros can still be sent: the coin's own transfer needs none of them. */
export const OffButEurosStillLeave: Story = {
  name: "Unavailable, euros still leave",
  parameters: { world: { replies: [refused(BALANCES), ...money()] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /Send euros/ }));
    await expect(canvas.getByRole("textbox", { name: "Amount" })).toBeVisible();
  },
};
