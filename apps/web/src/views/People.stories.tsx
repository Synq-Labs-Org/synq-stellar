import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, ok, refused } from "../../.storybook/example.ts";
import { contactReplies } from "../../.storybook/contacts.ts";
import { view } from "../../.storybook/frames.tsx";
import { emptyPeople, peopleLive, somePeople } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { People } from "./People.tsx";

const ACCEPT = /\/accept$/;
const world = { replies: [ok(ACCEPT, { chatId: "88888888-1111-4111-8111-888888888888" }), ...contactReplies] };

const meta = {
  title: "Contacts/People",
  component: People,
  parameters: { ...view(world, 720), docs: { story: { inline: false, iframeHeight: 720 }, description: { component:
    "The Contacts page: the sky, one person's card, the plain list and adding a friend. It is one page for contacts and requests; there is no other." } } },
  args: { people: peopleLive(), me: ADA, onJoined: fn() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof People>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensTheListAndAddFriendAndEscapeReturns: Story = {
  name: "Opens the list and Add friend, and Escape returns",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Show contacts as a list" }));
    await waitFor(() => expect(canvas.getByRole("dialog", { name: "All contacts" })).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvas.getByRole("button", { name: "Show contacts as a list" })).toHaveFocus());
    await userEvent.click(canvas.getByRole("button", { name: "Add friend" }));
    await waitFor(() => expect(canvas.getByRole("dialog", { name: "Add a friend" })).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvas.getByRole("button", { name: "Add friend" })).toHaveFocus());
  },
};
export const Accept: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Accept/ }));
    await waitFor(() => expect(args.people.reload).toHaveBeenCalled());
    await waitFor(async () => expect(await canvas.findByText(/are now contacts/)).toBeVisible());
    await expect(asked.filter((a) => ACCEPT.test(a.path))).toHaveLength(1);
  },
};
export const ActionRefused: Story = {
  parameters: { world: { replies: [refused(ACCEPT, "INTERNAL", 500), ...contactReplies] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Accept/ }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const Empty: Story = { args: { people: peopleLive(emptyPeople) } };
export const Loading: Story = { args: { people: peopleLive(null, { loading: true }) } };
export const NotRead: Story = { args: { people: peopleLive(null, { error: new Error("no answer") }) } };
export const LiveUpdatesInterrupted: Story = { args: { people: peopleLive(somePeople, { stream: "reconnecting" }) } };
export const Offline: Story = { parameters: { world: { ...world, offline: true } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
