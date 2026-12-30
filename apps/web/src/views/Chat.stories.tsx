import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useState } from "react";
import { expect, fn, waitFor, within } from "storybook/test";
import { chatEventFor } from "../../test/app-fixtures.ts";
import { GROUP, LONG_NAME, ok, refused } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { asked } from "../../.storybook/world.ts";
import { Chat } from "./Chat.tsx";

const events = [
  chatEventFor("1", { role: "CREATOR" }, "MEMBER_JOINED"),
  chatEventFor("2", { text: "Let's keep half of it liquid." }),
  chatEventFor("3", { text: "Agreed. <b>not markup</b> https://example.invalid stays text." }),
];
const POST = /\/messages$/;

const meta = {
  title: "Groups/Chat",
  component: Chat,
  args: { groupId: GROUP, events, names: () => "Ada Example", me: "u2", onPosted: fn(), panel: false, stream: "live", quiet: false },
  argTypes: { events: { control: false }, names: { control: false }, colours: { control: false }, lead: { control: false }, stream: { control: "inline-radio", options: ["live", "connecting", "reconnecting"] } },
  parameters: { world: { replies: [ok(POST, chatEventFor("9", { text: "Hello" }))] }, docs: { description: { component: "A group's messages and money events, with the box to write in. Everything is shown as text; nothing in a message is run or linked." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Chat>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** Every list item put into the log from now on, by its text. Nothing already there may be put in again. */
const arrivals = (log: HTMLElement) => {
  const texts: string[] = [];
  const watch = new MutationObserver((changes) => {
    for (const node of changes.flatMap((change) => [...change.addedNodes])) if (node instanceof HTMLElement) texts.push(node.textContent ?? "");
  });
  watch.observe(log, { childList: true, subtree: true });
  return { texts, stop: () => watch.disconnect() };
};
let arrive: (() => void) | null = null;
export const NewMessageAloneEntersTheLog: Story = {
  render: function Arriving(args) {
    const [shown, setShown] = useState(args.events);
    useEffect(() => { arrive = () => setShown((all) => [...all, chatEventFor("4", { text: "See you Friday." })]); }, []);
    return <Chat {...args} events={shown} />;
  },
  play: async ({ canvas }) => {
    const log = canvas.getByRole("log", { name: "Group messages" });
    await expect(within(log).getByRole("list").parentElement).toBe(log);
    const watch = arrivals(log);
    arrive!();
    await waitFor(() => expect(canvas.getByText("See you Friday.")).toBeVisible());
    watch.stop();
    await expect(watch.texts).toHaveLength(1);
    await expect(watch.texts[0]).toContain("See you Friday.");
    await expect(canvas.getByRole("log")).toBe(log);
  },
};
export const Mine: Story = { args: { me: "u1" } };
export const Empty: Story = { args: { events: [] } };
export const Connecting: Story = { args: { events: [], stream: "connecting" } };
export const CannotBeRead: Story = { args: { events: [], stream: "reconnecting" } };
export const LongName: Story = { args: { names: () => LONG_NAME } };
export const Send: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "Hello{Enter}");
    await waitFor(() => expect(args.onPosted).toHaveBeenCalled());
  },
};
export const NotSentThenAgain: Story = {
  parameters: { world: { replies: [refused(POST, "INTERNAL", 500)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox"), "Hello{Enter}");
    await userEvent.click(await canvas.findByRole("button", { name: /again|retry/i }));
    await waitFor(() => expect(asked).toHaveLength(2));
    await expect(asked[0]!.key).toBe(asked[1]!.key);
  },
};
