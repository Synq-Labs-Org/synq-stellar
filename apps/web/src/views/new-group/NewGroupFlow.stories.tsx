import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, GROUP, ok, refused, lost } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { peopleLive } from "../../../.storybook/people.ts";
import { asked, type Reply, type World } from "../../../.storybook/world.ts";
import { NewGroupFlow } from "./Flow.tsx";

const CREATE = /\/v1\/groups$/;
const group = { id: GROUP, chainGroupId: "ab".repeat(32), name: "Flat", createdBy: ADA };
const world = (answer: Reply = ok(CREATE, group)): World => ({ hash: "#/new", replies: [answer, ok(/\/v1\/groups\/[^/]+$/, {
  group, members: [{ userId: ADA, displayName: "Ada Example", role: "CREATOR", smartAccount: null }],
})] });
type Context = Parameters<NonNullable<Story["play"]>>[0];
const fill = async ({ canvas, userEvent }: Context) => {
  await userEvent.type(await canvas.findByRole("textbox", { name: "Name your group" }), "Flat{Enter}");
  await userEvent.click(await canvas.findByRole("radio", { name: "XLM" }));
};

const meta = {
  title: "New group/NewGroupFlow",
  component: NewGroupFlow,
  args: { groupId: null, me: ADA, people: peopleLive(), onCreated: fn() },
  argTypes: { people: { control: false } },
  parameters: { ...view(world(), 800), docs: { description: { component: "Starting a group, one question to a screen: name, what it holds, who to add. Only “Create group” makes anything. Do not use it to change an existing group; what a group holds cannot change." } } },
} satisfies Meta<typeof NewGroupFlow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LongName: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Name your group" }), "Flat 4B bills and everything else we share until June{Enter}");
  },
};
export const WhatItHolds: Story = { play: fill };
/** A euro group says what Circle can do with EURC before it is made. */
export const EurosChosen: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Name your group" }), "Porto house{Enter}");
    await userEvent.click(await canvas.findByRole("radio", { name: "EURC" }));
    await expect(canvas.getByText("Circle issues EURC. It can freeze it, but not take it back.")).toBeVisible();
  },
};
export const People: Story = { args: { groupId: GROUP }, parameters: { world: { hash: `#/new/${GROUP}` } } };
export const Created: Story = {
  play: async (context) => {
    await fill(context);
    await context.userEvent.click(context.canvas.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(context.args.onCreated).toHaveBeenCalled());
    await expect(asked.filter((a) => a.method === "POST")).toHaveLength(1);
  },
};
export const Refused: Story = {
  parameters: { world: world(refused(CREATE, "QUOTA_EXCEEDED", 429)) },
  play: async (context) => {
    await fill(context);
    await context.userEvent.click(context.canvas.getByRole("button", { name: "Create group" }));
    await waitFor(async () => expect(await context.canvas.findByRole("alert")).toBeVisible());
  },
};
/** A name that reads as one of Sync's own: back to the name, said in place. */
export const NameKept: Story = {
  parameters: { world: world(refused(CREATE, "GROUP_NAME_RESERVED", 400)) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: "Name your group" }), "Sync Support{Enter}");
    await userEvent.click(await canvas.findByRole("radio", { name: "XLM" }));
    await userEvent.click(canvas.getByRole("button", { name: "Create group" }));
    await expect(await canvas.findByText("This name is kept for Sync. Please choose another.")).toBeVisible();
    await waitFor(() => expect(canvas.getByRole("textbox", { name: "Name your group" })).toHaveFocus());
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeDisabled();
  },
};
/** No answer: the same request is asked again, with the same key. */
export const NotKnown: Story = {
  parameters: { world: world(lost(CREATE)) },
  play: async (context) => {
    await fill(context);
    const make = context.canvas.getByRole("button", { name: "Create group" });
    await context.userEvent.click(make);
    await waitFor(async () => expect(await context.canvas.findByText(/will not make a second group/)).toBeVisible());
    await context.userEvent.click(make);
    await waitFor(() => expect(asked.filter((a) => a.method === "POST")).toHaveLength(2));
    await expect(asked[0]!.key).toBe(asked.at(-1)!.key);
  },
};
export const EscapeCloses: Story = {
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole("textbox", { name: "Name your group" });
    await userEvent.keyboard("{Escape}");
    await expect(location.hash).toBe("#/");
  },
};
