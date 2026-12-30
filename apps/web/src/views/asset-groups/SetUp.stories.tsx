import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { page, view } from "../../../.storybook/frames.tsx";
import { ada, at, groupPage, invited, LONG_NAME, notStarted, ravi, refused, serve, sixteen, stored, world } from "../group/start/stories.data.ts";
import { LockStep, WhoStep } from "./SetUp.tsx";

const fresh = { asset: notStarted };
const local = stored("MIXED");
const who = { local, hash: at("vault", "who") };
const meta = {
  title: "Groups/Getting started/Set up",
  component: WhoStep,
  subcomponents: { LockStep },
  parameters: {
    ...view(world(fresh, who), 760),
    docs: { description: { component: "Who starts the group, and what it holds. Neither can change afterwards." } },
  },
  decorators: [page("vault")],
  render: groupPage("vault"),
} satisfies Meta;

export default meta;
type Story = StoryObj;
const body = () => within(document.body);
const lock: NonNullable<Story["play"]> = async ({ userEvent }) => {
  await userEvent.click(await body().findByRole("button", { name: "Yes, that's everyone" }));
  await body().findByRole("heading", { name: "Ready to lock in?" });
};

export const IsEveryoneHere: Story = {};
export const SomeoneHasNoWallet: Story = { parameters: { world: world({ ...fresh, members: [ada, { ...ravi, smartAccount: null }] }, who) } };
export const SixteenAndLongNames: Story = { parameters: { world: world({ ...fresh, members: sixteen }, who) } };
export const SomeoneIsInvited: Story = {
  render: groupPage("vault", invited("Noor Example")),
  play: async ({ userEvent }) => {
    await userEvent.click(await body().findByRole("button", { name: "Yes, that's everyone" }));
    await expect(await body().findByRole("button", { name: "Wait for Noor Example" })).toBeVisible();
  },
};
export const InvitedWithALongName: Story = { render: groupPage("vault", invited(LONG_NAME)) };
export const MembersNotReadable: Story = {
  parameters: { world: { ...who, replies: [refused(/\/v1\/groups\/[^/]+$/), ...serve(fresh)] } },
};
export const ReadyToLockIn: Story = { play: lock };
export const ReadyToLockInXlmOnly: Story = { parameters: { world: world(fresh, { ...who, local: stored("XLM_ONLY") }) }, play: lock };
export const Offline: Story = { parameters: { world: world(fresh, { ...who, offline: true }) }, play: lock };
export const MoreOptions: Story = {
  play: async (context) => {
    await lock(context);
    await context.userEvent.click(body().getByRole("button", { name: "More options" }));
    await expect(body().getByRole("checkbox", { name: /Allow adding one coin alone/ })).not.toBeChecked();
  },
};
export const ChangingTheCoins: Story = {
  play: async (context) => {
    await lock(context);
    await context.userEvent.click(body().getByRole("button", { name: "Change" }));
  },
};
