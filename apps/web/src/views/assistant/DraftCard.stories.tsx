import type { Meta, StoryObj } from "@storybook/react-vite";
import { GROUP } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import type { DraftCardData } from "../../lib/assistant.ts";
import { DraftCard } from "./DraftCard.tsx";

const OPEN = "0d0f0000-1111-4111-8111-000000000001";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const card = (title: DraftCardData["title"], body: Partial<DraftCardData["body"]> = {}, minutes = 0): DraftCardData => ({
  type: "DRAFT", ref: "k_bcdfghjk_b", title, net: "Test money", source: { words: "your message", at: ago(minutes), oneSource: true },
  closing: "Sync doesn't give advice. That choice is yours.", fingerprint: "a".repeat(64),
  body: {
    what: "PAYMENT", open: OPEN, only: "Only Ada can open this", read: null,
    rows: [
      { label: "To", now: null, next: "@ravi", said: ["you wrote “@ravi”"] },
      { label: "Amount", now: null, next: "12 USDC", said: ["you wrote “12”"] },
    ],
    notes: ["Nothing has been sent or created. You check the form and sign it yourself."],
    ...body,
  },
});

const RULES = card("Rules from your chat", {
  what: "RULES", only: null, read: "Read 12 messages since 24 Dec.",
  rows: [
    { label: "Cash kept (USDC)", now: "40%", next: "30%", said: ["You, 24 Dec: “keep 30% in cash”", "Ravi, 24 Dec: “we said keep thirty in cash, because the flights have to be paid before the end of the month and nobody wants to wait”"] },
    { label: "In a day (USDC)", now: "100 USDC", next: null, said: ["Mei, 24 Dec: “50 USDC a day?”", "Different figures were written. Nothing was chosen for you."] },
  ],
});

const meta = {
  title: "Sync/Form card",
  component: DraftCard,
  args: { card: card("A payment for you to check"), groupId: GROUP, mine: true },
  argTypes: { card: { control: false } },
  parameters: { docs: { description: { component: "What would be filled or changed, beside the person's own words. The one thing to press opens the form's page; nothing here signs, sends or approves." } } },
  decorators: [width(520)],
} satisfies Meta<typeof DraftCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ARequest: Story = { args: { card: card("A request for you to check", { what: "REQUEST", notes: ["Nothing has been asked yet. You check the form and send it yourself. Asking moves no money."] }) } };
export const Rules: Story = { args: { card: RULES } };
export const AddingMoney: Story = {
  args: { card: card("Adding money for you to check", { what: "DEPOSIT", rows: [{ label: "Amount", now: null, next: "50 USDC", said: ["you wrote “50”"] }, { label: "Coin", now: null, next: null, said: [] }] }) },
};
export const SomebodyElses: Story = { args: { mine: false } };
export const LastMinute: Story = { args: { card: card("A payment for you to check", {}, 14.5) } };
export const Ended: Story = { args: { card: card("A payment for you to check", {}, 20) } };
export const NothingToOpen: Story = {
  args: { card: card("Swapping", { what: "SWAP", open: null, only: null, rows: [], notes: ["Swapping is not available in this test version of Sync."] }) },
};
