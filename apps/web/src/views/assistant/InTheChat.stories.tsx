import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, within } from "storybook/test";
import { chatEventFor } from "../../../test/app-fixtures.ts";
import { GROUP, ok, refused } from "../../../.storybook/example.ts";
import { page } from "../../../.storybook/frames.tsx";
import { ASKED, DISTRESS, groupStatus, own as fromApp, OWN_FIGURES, shown, turn, wish } from "../../../.storybook/assistant.ts";
import { AssistantOn } from "../../lib/assistant.ts";
import { Chat } from "../Chat.tsx";
import { coinUsdc, lookBackDefault } from "./cards/market-fixtures.ts";
import { OPTIONS_DEFAULT } from "./cards/options-story-data.ts";

const ME = "cccccccc-1111-4111-8111-cccccccccccc";
const events = [
  { ...chatEventFor("1", { text: "Keep at least 20% in cash please." }), actor: "u2" },
  { ...chatEventFor("2", { text: "@Sync can we invest some of this?" }), id: ASKED, actor: ME },
];
const STATUS = /\/assistant$/;
const GROUP_TURNS = /\/groups\/[^/]+\/assistant\/turns/;
const PRIVATE_TURNS = /\/v1\/assistant\/turns/;
const world = (status = groupStatus(), turns = [turn()], own = [turn({ kind: "PRIVATE", questionEvent: null, question: "what is my share?", answer: shown() as never })]) => ({
  world: { replies: [ok(GROUP_TURNS, { turns }), ok(STATUS, status), ok(PRIVATE_TURNS, { turns: own }), ok(/\/assistant\/wishes/, { wishes: [wish(), wish({ id: "eeeeeeee-1111-4111-8111-eeeeeeeeeeee", group: null, words: "saving for a trip in summer" })] }), ok(/\/messages$/, { ...events[1], seq: "3", id: "00000000-0000-4000-8000-000000000003" })] },
});

const meta = {
  title: "Sync/In the chat",
  component: Chat,
  args: { groupId: GROUP, events, names: (id: string) => (id === ME ? "Ada Example" : "Mei Example"), me: ME, onPosted: fn() },
  argTypes: { events: { control: false }, names: { control: false } },
  parameters: {
    ...world(),
    docs: { story: { inline: false, iframeHeight: 720 }, description: { component: "The group chat where the server has Sync's AI switched on. Where it has not, the chat is the plain one." } },
  },
  decorators: [(Story) => <AssistantOn.Provider value={true}><Story /></AssistantOn.Provider>, page("chat")],
} satisfies Meta<typeof Chat>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Answered: Story = {};
/** A row of the chat is as wide as its words, and a card fills the column all the same. */
const cardsFill: Story["play"] = async ({ canvas, canvasElement }) => {
  for (const card of [OPTIONS_DEFAULT, coinUsdc, lookBackDefault]) await canvas.findByRole("region", { name: card.title });
  const list = canvasElement.querySelector(".messages")!;
  const { paddingLeft, paddingRight } = getComputedStyle(list);
  const column = list.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
  for (const card of canvasElement.querySelectorAll(".sync-picture")) {
    await expect(card.getBoundingClientRect().width).toBeGreaterThanOrEqual(column - 42);
    await expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(list.getBoundingClientRect().right + 1);
  }
};
const withCards = world(groupStatus(), [turn({ answer: shown({ blocks: [], cards: [OPTIONS_DEFAULT, { type: "TEST_LINE", words: "This is a test version, and its coins have no value." }, coinUsdc, lookBackDefault] } as never) as never })]);
export const Cards: Story = { parameters: withCards, play: cardsFill! };
export const CardsOnAPhone: Story = { ...Cards, globals: { viewport: { value: "phone", isRotated: false } } };
export const OnlyMe: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Ask Sync" }));
    await userEvent.click(canvas.getByRole("option", { name: /only me/ }));
    await expect(await canvas.findByText("what is my share?")).toBeVisible();
  },
};
export const NoYesYet: Story = {
  parameters: world(groupStatus({ me: false, consented: false }), []),
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Message" }), "@Sync hello");
    await userEvent.click(canvas.getByRole("button", { name: "Send" }));
  },
};
export const OffForTheGroup: Story = { parameters: world(groupStatus({ on: false }), []) };
export const OwnSwitchOffYesKept: Story = {
  parameters: world(groupStatus({ switch: "OFF", consented: true }), []),
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Message" }), "@Sync hello");
    await userEvent.click(canvas.getByRole("button", { name: "Send" }));
  },
};
export const NotSetInGroup: Story = {
  parameters: world(groupStatus({ switch: "UNSET", consented: true }), []),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Ask Sync" }));
    await userEvent.click(canvas.getByRole("option", { name: /only me/ }));
  },
};
export const TheServiceFails: Story = { parameters: { world: { replies: [refused(STATUS, "INTERNAL", 500), ok(GROUP_TURNS, { turns: [] })] } } };
export const AnswerFromTheApp: Story = { parameters: world(groupStatus({ me: false, consented: false }), [], [fromApp(OWN_FIGURES)]) };
export const Distress: Story = { parameters: world(groupStatus({ me: false, consented: false }), [], [fromApp(DISTRESS, { question: "@Sync I am in a dark place" })]) };
export const WhatSyncRemembers: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Ask Sync" }));
    await userEvent.click(canvas.getByRole("option", { name: /settings/ }));
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(await body.findByRole("button", { name: /What Sync remembers/ }));
    await expect(await body.findByText("“keep half safe”")).toBeVisible();
  },
};
