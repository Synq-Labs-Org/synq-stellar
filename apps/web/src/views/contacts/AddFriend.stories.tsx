import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused, uuid } from "../../../.storybook/example.ts";
import { contactReplies, quietActions } from "../../../.storybook/contacts.ts";
import { view } from "../../../.storybook/frames.tsx";
import { person } from "../../../.storybook/people.ts";
import { asked, copied } from "../../../.storybook/world.ts";
import { AddFriend } from "./AddFriend.tsx";

const FIND = /\/v1\/people\/find$/;
const INVITE = /\/v1\/me\/invite-link$/;
const link = { expiresAt: "2099-01-01T00:00:00.000Z", used: 0, maxUses: 20 };
const made: typeof contactReplies = [
  [INVITE, (a) => new Response(JSON.stringify(a.method === "POST" ? { ...link, token: "t".repeat(43) } : { link: null }), { headers: { "content-type": "application/json" } })],
];
const found = (relation: "NONE" | "REQUESTED" | "INCOMING" | "CONTACT" | "BLOCKED" | "SELF") => ({ replies: [
  ok(FIND, { person: person(uuid("d"), "asha", "Asha Example", { relation, requestId: relation === "INCOMING" ? uuid("5") : null, chatId: relation === "CONTACT" ? uuid("9") : null }) }),
] });

const meta = {
  title: "Contacts/AddFriend",
  component: AddFriend,
  parameters: { ...view({ replies: contactReplies }), docs: { story: { inline: false, iframeHeight: 640 }, description: { component:
    "Adds somebody by their exact username, or by a link of your own. It never suggests or lists people." } } },
  decorators: [(Story) => <div className="contacts" data-adding="typing"><Story /></div>],
  args: { me: uuid("a"), online: true, busy: false, version: 0, withLink: false, actions: quietActions(), onFound: fn(), onClose: fn() },
  argTypes: { actions: { control: false } },
} satisfies Meta<typeof AddFriend>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const search = async ({ canvas, userEvent }: Play, name = "@Asha") => {
  await userEvent.type(canvas.getByRole("searchbox"), name);
  await userEvent.keyboard("{Enter}");
};

export const Default: Story = {};
export const FindsAPersonAndAddsThem: Story = {
  name: "Finds a person and adds them",
  play: async (play) => {
    await search(play);
    await play.userEvent.click(await play.canvas.findByRole("button", { name: /^Add .*asha/i }));
    await expect(play.args.actions.add).toHaveBeenCalled();
    await expect(asked.filter((a) => FIND.test(a.path))[0]!.query.get("username")).toBe("asha");
  },
};
export const Nobody: Story = {
  parameters: { world: { replies: [refused(FIND, "RESOURCE_NOT_FOUND", 404)] } },
  play: async (play) => { await search(play); await waitFor(async () => expect(await play.canvas.findByText(/Nobody has the username/)).toBeVisible()); },
};
export const NameNotAllowed: Story = { play: async (play) => { await search(play, "9a"); await expect(asked.filter((a) => FIND.test(a.path))).toHaveLength(0); } };
export const Looking: Story = { parameters: { world: { replies: [never(FIND)] } }, play: async (play) => { await search(play); await waitFor(async () => expect(await play.canvas.findByText("Looking…")).toBeVisible()); } };
export const SearchFailed: Story = {
  parameters: { world: { replies: [refused(FIND, "RATE_LIMITED", 429)] } },
  play: async (play) => { await search(play); await waitFor(async () => expect(await play.canvas.findByRole("alert")).toBeVisible()); },
};
export const AlreadyRequested: Story = { parameters: { world: found("REQUESTED") }, play: async (play) => { await search(play); await play.canvas.findByText("Requested"); } };
export const TheyAskedYou: Story = { parameters: { world: found("INCOMING") }, play: async (play) => { await search(play); await play.canvas.findByRole("button", { name: /^Accept/ }); } };
export const AlreadyAContact: Story = { parameters: { world: found("CONTACT") }, play: async (play) => { await search(play); await play.canvas.findByRole("link", { name: /^Message/ }); } };
export const Blocked: Story = { parameters: { world: found("BLOCKED") }, play: async (play) => { await search(play); await play.canvas.findByRole("button", { name: /^Unblock/ }); } };
export const Yourself: Story = { parameters: { world: found("SELF") }, play: async (play) => { await search(play); await play.canvas.findByText("This is you"); } };
export const InviteLinkCopied: Story = {
  args: { withLink: true },
  parameters: { world: { replies: made } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Create invite link" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Copy" }));
    await waitFor(() => expect(copied.at(-1)).toContain("#/invite/"));
  },
};
export const Offline: Story = { args: { online: false }, play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: "Find" })).toBeDisabled(); } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
