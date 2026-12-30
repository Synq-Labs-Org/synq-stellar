import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { GROUP } from "../../../.storybook/example.ts";
import { AT, DISTRESS, own, OWN_FIGURES, turn, WAY_OUT } from "../../../.storybook/assistant.ts";
import { Turn } from "./Turn.tsx";

const ME = "cccccccc-1111-4111-8111-cccccccccccc";
const failed = (state: "FAILED" | "STOPPED" | "REFUSED", reason: string, sentence: string) => turn({ state, reason, sentence, answer: null });

const meta = {
  title: "Sync/Turn",
  component: Turn,
  args: { turn: turn(), groupId: GROUP, me: ME, names: () => "Ravi Example", onStop: fn(), onWrong: fn(), onAgain: fn(), onShowMessage: fn() },
  argTypes: { turn: { control: false }, names: { control: false }, ready: { control: false } },
  parameters: { docs: { description: { component: "One question to Sync and what became of it. This shape is made only from a turn the server sent." } } },
  decorators: [(Story) => <ol className="messages"><Story /></ol>, width(560)],
} satisfies Meta<typeof Turn>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Answered: Story = {};
export const Waiting: Story = { args: { turn: turn({ state: "QUEUED", answer: null }) } };
export const Working: Story = { args: { turn: turn({ state: "RUNNING", answer: null }) } };
export const NamedStep: Story = { args: { turn: turn({ state: "RUNNING", answer: null }), step: "Reading the ledger" } };
export const SomebodyElsesWaiting: Story = { args: { turn: turn({ state: "QUEUED", answer: null }), me: "other" } };
export const OnlyYou: Story = { args: { turn: turn({ kind: "PRIVATE", questionEvent: null, question: "what is my share?" }) } };
export const MarkedWrong: Story = { args: { turn: turn({ wrong: { by: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb", at: AT } }) } };
export const Stopped: Story = { args: { turn: failed("STOPPED", "STOPPED", "This question was stopped.") } };
export const TooSlow: Story = { args: { turn: failed("FAILED", "TIMED_OUT", "Sync took too long. Ask again, or use the buttons.") } };
export const LimitReached: Story = { args: { turn: failed("REFUSED", "BUDGET_ALL", "Today's limit is reached. Everything else works.") } };
export const SourceGone: Story = { args: { turn: failed("FAILED", "SOURCE_GONE", "Something this answer used may no longer be read. Ask again.") } };
export const WithAReadyAnswer: Story = { args: { turn: failed("REFUSED", "MODEL_BUSY", "The service that writes Sync's answers is busy. Use the buttons, or ask again later."), ready: <p className="sync-note">A ready-made answer from the app would stand here.</p> } };
export const NotUnderstood: Story = { args: { turn: turn({ answer: { outcome: "ANSWER", chart: 1 } }) } };
export const FromTheApp: Story = { args: { turn: own(OWN_FIGURES), onForget: fn() } };
export const TheWayOut: Story = { args: { turn: own(WAY_OUT), onForget: fn() } };
export const Distress: Story = { args: { turn: own(DISTRESS), onForget: fn() } };
export const Removed: Story = { args: { turn: turn({ answer: null }) } };
export const ForgetAsked: Story = {
  args: { turn: own(OWN_FIGURES), onForget: fn() },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Forget" })); },
};
