import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, waitFor } from "storybook/test";
import { GROUP } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import { agreed, card, mark, marks, sixteen, two } from "../../../.storybook/wishes.ts";
import type { Reply } from "../../../.storybook/world.ts";
import { announceMemoryNews } from "../../lib/assistant.ts";
import { Differ } from "./Differ.tsx";

const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** The read, and what a move, a withdrawal or a fill is told. */
const server = (read: () => Response | Promise<Response>, changed: () => Response | Promise<Response> = () => answer({ ok: true, reason: null })): Reply[] =>
  [[/\/assistant\/marks$/, (asked) => (asked.method === "GET" ? read() : changed())], [/\/marks\/withdraw$/, changed]];
const world = (...cards: Parameters<typeof marks>) => ({ replies: server(() => answer(marks(...cards))) });
const move = async (canvas: { findByRole: (role: string, options: { name: RegExp }) => Promise<HTMLElement> }) => {
  const slider = await canvas.findByRole("slider", { name: /Your mark/ });
  await fireEvent.change(slider, { target: { value: "40" } });
  await fireEvent.blur(slider);
};

const meta = {
  title: "Sync/You two differ",
  component: Differ,
  args: { groupId: GROUP, events: [], stream: "live" },
  argTypes: { events: { control: false }, onGrown: { control: false } },
  parameters: { world: world(two), docs: { description: { component: "Where members' own words give different figures, each sees every mark and moves only their own." } } },
  decorators: [(Story) => <ol className="messages"><Story /></ol>, width(560)],
} satisfies Meta<typeof Differ>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Two: Story = {};
export const Three: Story = { parameters: { world: world(card([mark(0, 5000), mark(1, 3000), mark(2, 0)])) } };
export const Sixteen: Story = { parameters: { world: world(sixteen) } };
export const BothCoins: Story = { parameters: { world: world(two, card([mark(0, 5000), mark(1, 3000)], { coin: "XLM" })) } };
export const YouHaveNoMark: Story = { parameters: { world: world(card([mark(1, 5000), mark(2, 3000)])) } };
export const YouAgree: Story = { parameters: { world: world(agreed) } };
export const AgreeButCannotFill: Story = { parameters: { world: world({ ...agreed, canFill: false }) } };
export const Nothing: Story = { parameters: { world: world() } };
export const SwitchedOff: Story = { parameters: { world: { replies: server(() => answer({ on: false, cards: [] })) } } };
export const Reading: Story = { parameters: { world: { replies: server(() => new Promise<Response>(() => {})) } } };
export const NotKnown: Story = {
  parameters: { world: { replies: server(() => answer({ error: { code: "INTERNAL", requestId: "example" } }, 500)) } },
  play: async ({ canvas }) => { await canvas.findByText(/not known/); },
};
export const Offline: Story = {
  parameters: { world: { offline: true, replies: server(() => Promise.reject(new TypeError("Failed to fetch"))) } },
  play: async ({ canvas }) => { await canvas.findByText(/You are offline/); },
};
let reads = 0;
export const ReadAgainFailed: Story = {
  parameters: { world: { replies: server(() => (reads++ === 0 ? answer(marks(two)) : answer({ error: { code: "INTERNAL", requestId: "example" } }, 500))) } },
  beforeEach: () => { reads = 0; },
  play: async ({ canvas }) => {
    await canvas.findByRole("heading", { name: "You two differ" });
    announceMemoryNews({ groupId: GROUP });
    await canvas.findByText(/as last read/);
    await expect(canvas.getByRole("slider")).toBeDisabled();
  },
};
export const SomebodyElseMoved: Story = {
  parameters: { world: { replies: server(() => answer(marks(reads++ === 0 ? two : card([mark(0, 5000), mark(1, 4500, { movedAt: "2026-12-25T10:45:00.000Z" })])))) } },
  beforeEach: () => { reads = 0; },
  play: async ({ canvas }) => {
    await canvas.findByText("30%");
    announceMemoryNews({ groupId: GROUP });
    await canvas.findByText("45%");
  },
};
const told = (reason: "CHANGED" | "TOO_FAST" | "NOT_FOUND"): Story => ({
  parameters: { world: { replies: server(() => answer(marks(two)), () => answer({ ok: false, reason })) } },
  play: async ({ canvas }) => {
    await move(canvas);
    await canvas.findByRole("alert");
  },
});
export const MoveRefusedChanged: Story = told("CHANGED");
export const MoveRefusedTooFast: Story = told("TOO_FAST");
export const MoveRefusedGone: Story = told("NOT_FOUND");
export const AnswerLost: Story = {
  parameters: { world: { replies: server(() => answer(marks(two)), () => Promise.reject(new TypeError("Failed to fetch"))) } },
  play: async ({ canvas }) => {
    await move(canvas);
    await canvas.findByText(/Not known whether your mark moved/);
  },
};
export const Hidden: Story = {
  parameters: { world: world(agreed) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Hide" }));
    await waitFor(() => expect(canvas.queryByRole("heading")).toBeNull());
  },
};
