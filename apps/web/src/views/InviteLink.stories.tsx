import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ahead, EVERYTHING, json, never, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { asked, copied, type Reply, type World } from "../../.storybook/world.ts";
import { InviteLink } from "./InviteLink.tsx";

const PATH = /\/v1\/me\/invite-link$/;
const link = (used = 2) => ({ expiresAt: ahead(60 * 24 * 7), used, maxUses: 20 });
const TOKEN = "a".repeat(43);
/** One address for reading, making and revoking. */
const server = (has: object | null): Reply => [PATH, ({ method }) => json(
  method === "POST" ? { ...link(0), token: TOKEN } : method === "DELETE" ? { ok: true } : { link: has })];
const world = (has: object | null = null): World => ({ replies: [server(has)] });

const meta = {
  title: "Contacts/InviteLink",
  component: InviteLink,
  parameters: { world: world(), docs: { description: { component: "A member's own invite link, for friends who are not on Sync yet. The link is shown only when it is made. Do not use it to add someone who already has an account." } } },
  decorators: [width(520)],
} satisfies Meta<typeof InviteLink>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(PATH, "INTERNAL", 500)] } } };
export const HasALink: Story = { parameters: { world: world(link()) } };
export const UsedUp: Story = { parameters: { world: world(link(20)) } };
export const MakeAndCopy: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Create invite link" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Copy" }));
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Copied" })).toBeVisible());
    await expect(copied[0]).toContain(`#/invite/${TOKEN}`);
  },
};
export const ClipboardRefused: Story = {
  parameters: { world: { ...world(), clipboard: "refused" } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Create invite link" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Copy" }));
    await waitFor(async () => expect(await canvas.findByText(/could not be copied/)).toBeVisible());
  },
};
export const Revoke: Story = {
  parameters: { world: world(link()) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Revoke the invite link" }));
    await userEvent.click(canvas.getByRole("button", { name: "Revoke the link" }));
    await waitFor(() => expect(asked.some((a) => a.method === "DELETE")).toBe(true));
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Create invite link" })).toBeVisible());
  },
};
export const CreationRefused: Story = {
  parameters: { world: { replies: [[PATH, ({ method }) => method === "GET" ? json({ link: null }) : json({ error: { code: "QUOTA_EXCEEDED", requestId: "example" } }, 429)] satisfies Reply] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Create invite link" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
