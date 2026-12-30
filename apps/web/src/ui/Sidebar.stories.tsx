import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, ago, ahead, GROUP, HASH, LONG_GROUP, LONG_NAME, ok, OTHER, refused, uuid } from "../../.storybook/example.ts";
import { emptyPeople, me, peopleLive, resource, somePeople } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { Sidebar, type ListedGroup } from "./Sidebar.tsx";

const group = (id: string, name: string, text?: string, minutes = 0): ListedGroup =>
  ({ id, chainGroupId: HASH, name, createdBy: ADA, lastMessage: text ? { text, senderName: "Ravi Example", at: ago(minutes) } : null });
const groups = [
  group(GROUP, "Lisbon trip fund", "Mei's 500 is in.", 12), group(OTHER, "Studio savings", "Rent is covered", 1500),
  group(uuid("7"), LONG_GROUP, "Added 40 USDC", 60 * 24 * 9), group(uuid("8"), "Sunday football"),
];
const LOGOUT = /\/v1\/auth\/logout$/;

const meta = {
  title: "UI/Sidebar",
  component: Sidebar,
  parameters: {
    layout: "fullscreen", world: { replies: [ok(LOGOUT, { ok: true })] },
    docs: { story: { inline: false, iframeHeight: 720 }, description: { component:
      "The chats and places at the left of every page; on a phone it is the home screen with the places as a bar at the bottom. There is one of it on a page." } },
  },
  decorators: [(Story) => <div className="shell" data-tab="home"><Story /></div>],
  args: {
    session: { user: { id: ADA, displayName: "Ada Example", username: "ada" }, expiresAt: ahead(600) },
    groups: resource<{ groups: ListedGroup[] }>({ groups }), people: peopleLive(), groupId: GROUP, chatId: null, at: null, photo: me, business: {}, notices: 1, onSignOut: fn(),
  },
  argTypes: { at: { control: "select", options: [null, "contacts", "wallet", "business", "account", "security", "services"] }, groups: { control: false }, people: { control: false } },
} satisfies Meta<typeof Sidebar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const FindsAChatByName: Story = {
  name: "Finds a chat by name",
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("link", { name: /Lisbon trip fund/ })).toHaveAttribute("aria-current", "page");
    await userEvent.type(canvas.getByRole("searchbox", { name: "Search chats" }), "studio");
    await expect(canvas.queryByRole("link", { name: /Lisbon trip fund/ })).toBeNull();
    await waitFor(() => expect(canvas.getByRole("link", { name: /Studio savings/ })).toBeVisible());
    await waitFor(() => expect(canvas.getByText("No person matches")).toBeVisible());
  },
};
export const AccountMenu: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const you = canvas.getByRole("button", { name: "You, your account" });
    await userEvent.click(you);
    await waitFor(() => expect(canvas.getByRole("link", { name: "Security" })).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await expect(you).toHaveAttribute("aria-expanded", "false");
    await expect(you).toHaveFocus();
    await userEvent.click(you);
    await userEvent.click(canvas.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(args.onSignOut).toHaveBeenCalled());
    await expect(asked.filter((a) => LOGOUT.test(a.path))).toHaveLength(1);
  },
};
export const SignOutRefused: Story = {
  parameters: { world: { replies: [refused(LOGOUT, "INTERNAL", 500)] } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "You, your account" }));
    await userEvent.click(canvas.getByRole("button", { name: "Sign out" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
    await expect(args.onSignOut).not.toHaveBeenCalled();
  },
};
export const NamesSayWhatIsWritten: Story = {
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: "Contacts, 1 waiting" })).toHaveTextContent("Contacts 1");
    await expect(canvas.getByRole("button", { name: "You, your account" })).toHaveTextContent("You");
  },
};
export const NothingYet: Story = { args: { groups: resource<{ groups: ListedGroup[] }>({ groups: [] }), people: peopleLive(emptyPeople), groupId: null, notices: 0 } };
export const Loading: Story = { args: { groups: resource<{ groups: ListedGroup[] }>(null, { loading: true }), people: peopleLive(null, { loading: true }) } };
export const ListsNotRead: Story = {
  args: { groups: resource<{ groups: ListedGroup[] }>(null, { error: new Error("no answer") }), people: peopleLive(null, { error: new Error("no answer") }) },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getAllByRole("button", { name: "Try again" })[0]!);
    await expect(args.groups.reload).toHaveBeenCalled();
  },
};
export const ManyUnread: Story = {
  play: async ({ canvas }) => { await expect(canvas.getByRole("link", { name: "Contacts, 99+ waiting (130)" })).toHaveTextContent("Contacts 99+"); },
  args: { notices: 120, people: peopleLive({ ...somePeople, chats: somePeople.chats.map((c) => ({ ...c, unread: 250, person: { ...c.person, displayName: LONG_NAME } })), unread: { messages: 500, requests: 130 } }) },
};
export const NoBusiness: Story = { args: { business: null } };
export const BusinessNotKnownYet: Story = { args: { business: { pending: true } } };
export const Tablet: Story = { globals: { viewport: { value: "tablet", isRotated: false } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
