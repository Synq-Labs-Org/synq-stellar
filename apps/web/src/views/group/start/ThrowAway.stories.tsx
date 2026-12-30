import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor, within } from "storybook/test";
import { view as world } from "../../../../.storybook/frames.tsx";
import { BYTES, GROUP, group, inForce, NOW, pausing, pin, view } from "../decisions-tab/story-data.ts";
import { json } from "./stories.data.ts";
import { ThrowAwaySheet } from "./ThrowAway.tsx";
import "./start.css";

const proposed = inForce();
let gone = false;
/** The server of one throw-away: the proposal stands until the signature is sent, then the rules are in force and paused. */
const replies = (paused = true) => {
  const [node, passkey, pause, signature, execution, rest] = pausing();
  return [
    node!, passkey!,
    [/\/discard$/, pause![1]] as const,
    [signature![0], (asked: Parameters<NonNullable<typeof signature>[1]>[0]) => { gone = true; return signature![1](asked); }] as const,
    execution!,
    [/\/terms$/, () => json(gone ? view(inForce("lending40", { paused }), null) : view(null, proposed))] as const,
    rest!,
  ];
};

const meta = {
  title: "Groups/Getting started/Throw away",
  component: ThrowAwaySheet,
  args: { where: { groupId: GROUP, group: group(), member: BYTES.me }, hash: proposed.hash, terms: view(null, proposed), onReload: fn(), onClose: fn() },
  beforeEach: () => { gone = false; return pin(); },
  parameters: {
    ...world({ replies: replies(), now: NOW }),
    docs: { description: { component: "Throwing the first rules away, held to the proposal that was on the screen." } },
  },
} satisfies Meta<typeof ThrowAwaySheet>;

export default meta;
type Story = StoryObj<typeof meta>;
const sheet = () => within(document.body);
const says = (text: string | RegExp): NonNullable<Story["play"]> => async () => {
  await expect(await sheet().findByText(text, undefined, { timeout: 8000 })).toBeVisible();
};

export const Asking: Story = {};
export const TheGroupOpenedMeanwhile: Story = { args: { terms: view(inForce(), null) }, play: says("The group has opened meanwhile. Nothing was sent.") };
export const AnotherProposalIsOpen: Story = { args: { terms: view(null, { ...proposed, hash: "0".repeat(64) }) }, play: says("These rules are not the open proposal any more. Nothing was sent.") };
export const ItOpenedJustBeforeSoItIsPaused: Story = {
  play: async (context) => {
    await waitFor(() => expect(sheet().getByRole("button", { name: "Approve with passkey" })).toBeEnabled());
    await context.userEvent.click(sheet().getByRole("button", { name: "Approve with passkey" }));
    await says(/so it is paused now/)(context);
  },
};
export const ItOpenedAndIsNotPaused: Story = {
  parameters: world({ replies: replies(false), now: NOW }),
  play: async (context) => {
    await waitFor(() => expect(sheet().getByRole("button", { name: "Approve with passkey" })).toBeEnabled());
    await context.userEvent.click(sheet().getByRole("button", { name: "Approve with passkey" }));
    await says(/open and not paused/)(context);
  },
};
