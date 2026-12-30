import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import { lost, never, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { EraseMessage } from "./EraseMessage.tsx";
import * as made from "./made-up.ts";
import * as say from "./words.ts";

const message = { groupId: made.GROUP, id: made.event.id, seq: "7", onErased: fn() };
const reading = (assistant: ReturnType<typeof made.assistant>) => ({ replies: [assistant, made.unread] });
const world = (on: boolean, ...replies: Parameters<typeof view>[0]["replies"] & object) => ({ replies: [made.assistant(on), made.unread, ...replies] });

const meta = {
  title: "Leaving/Erase message",
  component: EraseMessage,
  args: { message, onClose: fn() },
  parameters: { ...view(world(true)), docs: { description: { component: "Erasing one's own words. There is no undo." } } },
} satisfies Meta<typeof EraseMessage>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const press: Play = async ({ userEvent }) => {
  const button = await screen.findByRole("button", { name: "Erase" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
};

export const InAGroupWithTheAI: Story = {
  play: async () => {
    await expect(await screen.findByText(/its AI service keeps it/)).toBeVisible();
    await expect(screen.getByRole("button", { name: "Keep" })).toHaveFocus();
  },
};
const shows = (text: string | RegExp): Play => async (context) => { await press(context); await expect(await screen.findByText(text)).toBeVisible(); };

const line = /its AI service keeps it/;
const says: Play = async () => { await expect(await screen.findByText(line, {}, { timeout: 3000 })).toBeVisible(); };
const silent: Play = async () => {
  await waitFor(() => expect(screen.getByRole("button", { name: "Erase" })).toBeEnabled());
  await expect(screen.queryByText(line)).toBeNull();
};

/** Off now, but it may have been on when the message was read. */
export const InAGroupWithTheAIOff: Story = { parameters: { world: world(false) }, play: says };
export const InAGroupNeverOpenedToTheAI: Story = { parameters: { world: reading(made.assistant(false, false)) }, play: silent };
export const OnAServerWithNoAI: Story = { parameters: { world: reading(refused(/\/assistant$/, "ROUTE_NOT_FOUND", 404)) }, play: silent };
export const AIAnswerFailed: Story = { parameters: { world: reading(lost(/\/assistant$/)) }, play: says };
export const AIAnswerSlow: Story = { parameters: { world: reading(never(/\/assistant$/)) }, play: says };
export const InADirectChat: Story = { args: { message: { chatId: "example", id: "example", seq: "7", onErased: fn() } } };
// A request that never ends keeps its one-at-a-time lock for as long as the page lives, so this story has a message of its own.
export const Sending: Story = { args: { message: { ...message, id: "still-sending" } }, parameters: { world: world(true, never(/\/messages\//)) }, play: shows("Erasing…") };
export const Refused: Story = {
  parameters: { world: world(true, refused(/\/messages\//, "RESOURCE_NOT_FOUND", 404)) },
  play: async (context) => { await press(context); await expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible(); },
};
export const AnswerLost: Story = { parameters: { world: world(true, lost(/\/messages\//)) }, play: shows(say.UNKNOWN_ERASE) };
export const Offline: Story = { parameters: { world: { ...world(true), offline: true } } };
