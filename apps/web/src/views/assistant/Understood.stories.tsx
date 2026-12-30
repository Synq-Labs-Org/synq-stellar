import type { Meta, StoryObj } from "@storybook/react-vite";
import { GROUP } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import { items } from "../../../.storybook/wishes.ts";
import type { Reply } from "../../../.storybook/world.ts";
import { WishesOn } from "../../lib/assistant.ts";
import { Understood } from "./Understood.tsx";

const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const server = (read: () => Response | Promise<Response>, kept: () => Response | Promise<Response> = () => answer({ ok: true, id: "00000000-0000-4000-8000-0000000000aa", reason: null })): Reply[] =>
  [[/\/understood$/, read], [/\/v1\/assistant\/wishes$/, kept]];
const world = (list: unknown = items) => ({ replies: server(() => answer({ items: list })) });

const meta = {
  title: "Sync/What I understood",
  component: Understood,
  args: { turnId: "00000000-0000-4000-8000-0000000000bb", groupId: GROUP },
  parameters: { world: world(), docs: { description: { component: "What Sync took from the messages an answer read. Only one's own words can be kept." } } },
  decorators: [(Story) => <WishesOn.Provider value={true}><Story /></WishesOn.Provider>, width(520)],
} satisfies Meta<typeof Understood>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const open: Play = async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "What I understood" })); };
const choose: Play = async (context) => {
  await open(context);
  await context.userEvent.click(await context.canvas.findByRole("button", { name: "Remember this" }));
};
const keep: Play = async (context) => {
  await choose(context);
  await context.userEvent.click(context.canvas.getByRole("button", { name: "Everyone here" }));
};

export const Closed: Story = {};
export const Open: Story = { play: open };
export const ChoosingWhoSees: Story = { play: choose };
export const Nothing: Story = { parameters: { world: world([]) }, play: open };
export const Reading: Story = { parameters: { world: { replies: server(() => new Promise<Response>(() => {})) } }, play: open };
export const NotKnown: Story = { parameters: { world: { replies: server(() => answer({ error: { code: "INTERNAL", requestId: "example" } }, 500)) } }, play: open };
export const Offline: Story = { parameters: { world: { offline: true, replies: server(() => Promise.reject(new TypeError("Failed to fetch"))) } }, play: open };
export const Refused: Story = {
  parameters: { world: { replies: server(() => answer({ items }), () => answer({ ok: false, id: null, reason: "TOO_MANY" })) } },
  play: keep,
};
export const AnswerLost: Story = {
  parameters: { world: { replies: server(() => answer({ items }), () => Promise.reject(new TypeError("Failed to fetch"))) } },
  play: keep,
};
