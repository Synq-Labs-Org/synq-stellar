import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor, within } from "storybook/test";
import { ADA, ago, json, never, ok, RAVI, refused, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { emptyPeople, peopleLive, somePeople } from "../../.storybook/people.ts";
import { bill, billPart, chatBills, paidBy, receipt, request } from "../../.storybook/requests.ts";
import { asked } from "../../.storybook/world.ts";
import { DirectChat } from "./DirectChat.tsx";

const CHAT = uuid("8");
const MESSAGES = /\/messages$/;
const CARDS = /\/cards$/;
const message = (seq: string, senderId: string, text: string) => ({ id: uuid(seq), chatId: CHAT, seq, senderId, text, sentAt: ago(200 - Number(seq) * 10) });
const messages = [message("1", RAVI, "Did the flat deposit go out?"), message("2", ADA, "Yes, this morning."), message("3", RAVI, "Thank you!")];
const card = (n: string, over: object) => ({ id: uuid(n), seq: n, afterSeq: "2", kind: "REQUEST", createdAt: ago(100), request: null, receipt: null, intentId: null, ...over });

const post = (a: { method: string; body: unknown }) => a.method === "POST"
  ? json({ ...message("4", ADA, (a.body as { text: string }).text) }) : json({ messages, cursor: "3", open: true });
const world = { replies: [
  [MESSAGES, post] as const, ok(/\/read$/, { ok: true }), chatBills(),
  ok(CARDS, { cards: [card("5", { request: request() }), card("6", { kind: "PAYMENT_SENT", receipt: receipt() })], cursor: "6" }),
] as never };
const replaced = (...first: unknown[]) => ({ replies: [...first, ...(world.replies as unknown[])] as never });

const meta = {
  title: "Contacts/DirectChat",
  component: DirectChat,
  parameters: { ...view(world, 720), docs: { story: { inline: false, iframeHeight: 720 }, description: { component:
    "Messages between two contacts, with the requests and payments between them. Not end-to-end encrypted, and says so. A group's chat is its own view." } } },
  args: { chatId: CHAT, me: ADA, people: peopleLive() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof DirectChat>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SendsAMessageAndOpensAMoneyRequest: Story = {
  name: "Sends a message and opens a money request",
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("Thank you!");
    await userEvent.type(canvas.getByRole("textbox", { name: "Message" }), "Welcome{Enter}");
    await waitFor(async () => expect(await canvas.findByText("Welcome")).toBeVisible());
    await userEvent.click(canvas.getAllByRole("button", { name: /^Request money/ })[0]!);
    await expect(canvas.getByRole("form", { name: "Request money" })).toBeInTheDocument();
  },
};
/** The answer to a message was lost: Retry sends it under the same key. */
export const MessageNotConfirmed: Story = {
  parameters: { world: replaced([MESSAGES, (a: { method: string }) => a.method === "POST" ? Promise.reject(new TypeError("Failed to fetch")) : json({ messages, cursor: "3", open: true })]) },
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("Thank you!");
    await userEvent.type(canvas.getByRole("textbox", { name: "Message" }), "Welcome{Enter}");
    await userEvent.click(await canvas.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(asked.filter((a) => a.method === "POST" && MESSAGES.test(a.path))).toHaveLength(2));
    const [first, second] = asked.filter((a) => a.method === "POST" && MESSAGES.test(a.path));
    await expect(second!.key).toBe(first!.key);
  },
};
/** Every list item put into the log from now on, by its text. Nothing already there may be put in again. */
const arrivals = (log: HTMLElement) => {
  const texts: string[] = [];
  const watch = new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes])) if (node instanceof HTMLElement) texts.push(node.textContent ?? "");
  });
  watch.observe(log, { childList: true, subtree: true });
  return { texts, stop: () => watch.disconnect() };
};
let hear: ((arrived: ReturnType<typeof message>) => void) | null = null;
export const NewMessageAloneEntersTheLog: Story = {
  args: { people: peopleLive(somePeople, { listen: (listener) => { hear = listener; return () => {}; } }) },
  play: async ({ canvas }) => {
    await canvas.findByText("Thank you!");
    // What makes a bill is read by itself; it has arrived before the watch begins.
    await canvas.findByRole("button", { name: "Split a bill" });
    const log = canvas.getByRole("log", { name: "Direct messages" });
    await expect(within(log).getAllByRole("list")[0]!.parentElement).toBe(log);
    const watch = arrivals(log);
    hear!(message("9", RAVI, "See you Friday."));
    await waitFor(() => expect(canvas.getByText("See you Friday.")).toBeVisible());
    watch.stop();
    await expect(watch.texts).toHaveLength(1);
    await expect(watch.texts[0]).toContain("See you Friday.");
    await expect(canvas.getByRole("log")).toBe(log);
  },
};
export const Empty: Story = { parameters: { world: replaced(ok(MESSAGES, { messages: [], cursor: "0", open: true }), ok(CARDS, { cards: [], cursor: "0" })) } };
export const Reading: Story = { parameters: { world: replaced(never(MESSAGES), never(CARDS)) } };
export const Closed: Story = { parameters: { world: replaced(ok(MESSAGES, { messages, cursor: "3", open: false })) } };
export const NotRead: Story = { parameters: { world: replaced(refused(MESSAGES, "INTERNAL", 500)) } };
export const NotYours: Story = {
  parameters: { world: replaced(refused(MESSAGES, "RESOURCE_NOT_FOUND", 404)) },
  args: { people: peopleLive(emptyPeople) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("This chat is not here, or it is not yours.")).toBeVisible()); },
};
export const CardsNotRead: Story = { parameters: { world: replaced(refused(CARDS, "INTERNAL", 500)) } };
export const APaymentFailed: Story = { parameters: { world: replaced(ok(CARDS, { cards: [card("5", { kind: "PAYMENT_FAILED", intentId: "a".repeat(64) })], cursor: "5" })) } };
const oneCard = (over: object) => ok(CARDS, { cards: [card("5", over)], cursor: "5" });
export const PayRequestOpen: Story = {
  parameters: { world: replaced(oneCard({ request: request() })) },
  play: async ({ canvas }) => { await expect((await canvas.findAllByText("Half of the flat"))[0]).toBeVisible(); await expect(canvas.getAllByRole("button", { name: /^Pay/ })[0]).toBeEnabled(); },
};
export const PayRequestPaid: Story = {
  parameters: { world: replaced(oneCard({ request: request({ state: "paid", payments: [paidBy()] }) })) },
  play: async ({ canvas }) => {
    await expect((await canvas.findAllByText("Half of the flat"))[0]).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /^Pay/ })).toBeNull();
    await expect(canvas.getByText("No open requests between you.")).toBeInTheDocument();
  },
};
const noCards = ok(CARDS, { cards: [], cursor: "0" });
export const BillOpen: Story = {
  parameters: { world: replaced(noCards, chatBills([bill({ createdAt: ago(2 * 1440) })])) },
  play: async ({ canvas }) => {
    const shown = within(await canvas.findByRole("article", { name: "Bill: Dinner" }));
    await expect(shown.getByText("0 of 20 back to you")).toBeVisible();
    await expect(shown.getByRole("button", { name: "Remind" })).toBeEnabled();
  },
};
export const BillPaid: Story = {
  parameters: { world: replaced(noCards, chatBills([bill({ parts: [billPart({ state: "paid", paidAt: ago(20) })] })])) },
  play: async ({ canvas }) => {
    const shown = within(await canvas.findByRole("article", { name: "Bill: Dinner" }));
    await expect(shown.getByText("All 20 back to you")).toBeVisible();
    await expect(shown.queryByRole("button", { name: "Remind" })).toBeNull();
  },
};
const theirs = (part: Parameters<typeof billPart>[0]) =>
  bill({ creatorId: RAVI, direction: "I_OWE", parts: [billPart({ personId: ADA, mine: true, ...part })] });
export const BillToPay: Story = {
  parameters: { world: replaced(noCards, chatBills([theirs({})])) },
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Pay 20" })).toBeEnabled(); },
};
export const BillIPaid: Story = {
  parameters: { world: replaced(noCards, chatBills([theirs({ state: "paid", paidAt: ago(20) })])) },
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("You paid 20")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Pay 20" })).toBeNull();
  },
};
export const BillsNotRead: Story = {
  parameters: { world: replaced(refused(/\/bills$/, "INTERNAL", 500)) },
  play: async ({ canvas }) => { await expect(await canvas.findByText("The bills could not be read just now.")).toBeVisible(); },
};
export const LiveUpdatesInterrupted: Story = { args: { people: peopleLive(somePeople, { stream: "reconnecting" }) } };
export const Offline: Story = { parameters: { world: { ...world, offline: true } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
