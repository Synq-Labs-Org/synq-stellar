import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { GROUP } from "../../../.storybook/example.ts";
import { AT, HELP, QUOTE, SENTENCE, shown } from "../../../.storybook/assistant.ts";
import { Answer } from "./Answer.tsx";

const meta = {
  title: "Sync/Answer",
  component: Answer,
  args: { answer: shown(), groupId: GROUP, onShowMessage: fn() },
  argTypes: { answer: { control: false } },
  parameters: { docs: { description: { component: "An answer as the server showed it: only the value stands in the sentence, one always-visible line under it says what it is, where it was read and when; tags stay for messages, wishes and help." } } },
  decorators: [width(560)],
} satisfies Meta<typeof Answer>;

export default meta;
type Story = StoryObj<typeof meta>;

const YESTERDAY = "2026-12-24T09:15:00.000Z";
const PENDING = "40.00 USDC · payment · Sync records 16:40 · sent, not confirmed · don't send it again";
const CASH = "300.00 USDC · group cash · ledger 16:40";
const LENT = "600.00 USDC · group money lent out · ledger 16:40";
const OLD_PRICE = "0.12 USDC · price · price feed 24 Dec 09:15 (old)";
const DISPUTED = "sources disagree · group money held, cash and lent together (USDC) · ledger 16:40";
const UNKNOWN = "not known · lending rate (USDC) · ledger";

export const Figures: Story = {
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.queryByRole("button", { name: "Source: Ledger" })).toBeNull();
    await expect(canvas.getByText(/Group cash · ledger,/)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Source: Mei Example" }));
    await expect(canvas.getByRole("button", { name: "Source: Mei Example" })).toHaveAttribute("aria-expanded", "true");
  },
};
export const FigureOnly: Story = {
  args: {
    answer: shown({
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed: CASH }],
        sources: [{ kind: "FACT", printed: CASH, value: "300.00 USDC", what: "group cash", source: "ledger", at: AT, state: "OK" }],
      }],
    }),
  },
};
export const MultipleFigures: Story = {
  args: {
    answer: shown({
      blocks: [{
        kind: "SENTENCE",
        parts: [
          { kind: "TEXT", text: "The group holds " },
          { kind: "FACT", fact: "f_bcdfghjk_b", printed: CASH },
          { kind: "TEXT", text: " in cash and " },
          { kind: "FACT", fact: "f_bcdfghjk_c", printed: LENT },
          { kind: "TEXT", text: " lent out." },
        ],
        sources: [
          { kind: "FACT", printed: CASH, value: "300.00 USDC", what: "group cash", source: "ledger", at: AT, state: "OK" },
          { kind: "FACT", printed: LENT, value: "600.00 USDC", what: "group money lent out", source: "ledger", at: YESTERDAY, state: "OK" },
        ],
      }],
    }),
  },
};
export const NotFinished: Story = {
  args: {
    answer: shown({
      blocks: [
        {
          kind: "SENTENCE",
          parts: [{ kind: "TEXT", text: "Your payment: " }, { kind: "FACT", fact: "f_bcdfghjk_c", printed: PENDING }],
          sources: [{ kind: "FACT", printed: PENDING, value: "40.00 USDC", what: "payment", source: "Sync records", at: AT, state: "UNFINISHED", pending: "UNCONFIRMED" }],
        },
        SENTENCE,
      ],
    }),
  },
};
export const NotFinishedFigureOnly: Story = {
  args: {
    answer: shown({
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "FACT", fact: "f_bcdfghjk_c", printed: PENDING }],
        sources: [{ kind: "FACT", printed: PENDING, value: "40.00 USDC", what: "payment", source: "Sync records", at: AT, state: "UNFINISHED", pending: "UNCONFIRMED" }],
      }],
    }),
  },
};
export const OldFigure: Story = {
  args: {
    answer: shown({
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "TEXT", text: "The last price was " }, { kind: "FACT", fact: "f_bcdfghjk_b", printed: OLD_PRICE }, { kind: "TEXT", text: "." }],
        sources: [{ kind: "FACT", printed: OLD_PRICE, value: "0.12 USDC", what: "price", source: "price feed", at: YESTERDAY, state: "STALE" }],
      }],
    }),
  },
};
export const DisputedAndUnknown: Story = {
  args: {
    answer: shown({
      blocks: [
        {
          kind: "SENTENCE",
          parts: [{ kind: "TEXT", text: "The group balance is " }, { kind: "FACT", fact: "f_bcdfghjk_b", printed: DISPUTED }, { kind: "TEXT", text: "." }],
          sources: [{ kind: "FACT", printed: DISPUTED, value: "sources disagree", what: "group money held, cash and lent together (USDC)", source: "ledger", at: AT, state: "DISPUTED" }],
        },
        {
          kind: "SENTENCE",
          parts: [{ kind: "TEXT", text: "The lending rate is " }, { kind: "FACT", fact: "f_bcdfghjk_c", printed: UNKNOWN }, { kind: "TEXT", text: "." }],
          sources: [{ kind: "FACT", printed: UNKNOWN, value: "not known", what: "lending rate (USDC)", source: "ledger", at: null, state: "UNKNOWN" }],
        },
      ],
    }),
  },
};
export const LegacyStoredAnswer: Story = {
  args: {
    answer: shown({
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "TEXT", text: "The group holds " }, { kind: "FACT", fact: "f_bcdfghjk_b", printed: CASH }, { kind: "TEXT", text: "." }],
        sources: [{ kind: "FACT", printed: CASH }],
      }],
    }),
  },
};
export const Quote: Story = { args: { answer: shown({ blocks: [QUOTE] }) } };
export const QuoteCut: Story = { args: { answer: shown({ blocks: [{ ...QUOTE, text: "…Keep at least 20% in cash please.…" }] }) } };
export const QuoteTooLong: Story = { args: { answer: shown({ blocks: [{ ...QUOTE, text: "" }], buttons: [{ kind: "SOURCE", messageId: QUOTE.messageId }] }) } };
export const OwnNothingWaiting: Story = {
  args: {
    answer: shown({
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "TEXT", text: "I see nothing of yours waiting to be paid in what I read (records: 0, messages: 2, read at 16:40)." }],
        sources: [{ kind: "HELP", title: "When you don't know if a payment went through" }],
      }],
    }),
  },
};
export const HelpPassage: Story = { args: { answer: shown({ blocks: [HELP] }) } };
export const LongText: Story = { args: { answer: shown({ blocks: [{ ...QUOTE, name: "Maximiliana Theodora Vanderbilt-Konstantinopolous", text: "a".repeat(400) }, SENTENCE] }) } };
export const NotKnownAndSearched: Story = { args: { answer: shown({ unknown: ["Not known · free to take out now"], searched: ["cash", "lend", "agree"], closing: "NO_ADVICE" }) } };
export const OpenThisPage: Story = { args: { answer: shown({ buttons: [{ kind: "SCREEN", screen: "SEND" }, { kind: "SOURCE", messageId: QUOTE.messageId }] }) } };
export const AsksWhichPerson: Story = { args: { answer: shown({ outcome: "NEEDS_CLARIFYING", ask: "WHICH_PERSON", blocks: [] }) } };
export const CatchUp: Story = { args: { answer: shown({ blocks: [QUOTE], catchUp: { from: AT, to: AT, read: 12, mayNotRead: 2, mostUnread: false } }) } };
export const CatchUpMostlyUnread: Story = { args: { answer: shown({ blocks: [], catchUp: { from: AT, to: AT, read: 1, mayNotRead: 30, mostUnread: true } }) } };
export const OnlyEnglish: Story = { args: { answer: shown({ outcome: "CANNOT_ANSWER", reason: "LANGUAGE", blocks: [] }) } };
export const Refused: Story = { args: { answer: shown({ outcome: "CANNOT_ANSWER", reason: "ANSWER_REFUSED", blocks: [] }) } };
export const RefusedWithFigures: Story = {
  args: {
    answer: shown({
      outcome: "CANNOT_ANSWER",
      reason: "ANSWER_REFUSED",
      noAi: true,
      blocks: [{
        kind: "SENTENCE",
        parts: [{ kind: "FACT", fact: "f_bcdfghjk_b", printed: CASH }],
        sources: [{ kind: "FACT", printed: CASH, value: "300.00 USDC", what: "group cash", source: "ledger", at: AT, state: "OK" }],
      }],
    }),
  },
};
