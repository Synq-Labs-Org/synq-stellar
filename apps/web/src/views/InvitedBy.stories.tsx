import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { person, ravi } from "../../.storybook/people.ts";
import { InvitedBy } from "./InvitedBy.tsx";

const LINK = /\/invite-links\/[^/]+$/;
const as = (relation: "NONE" | "REQUESTED" | "INCOMING" | "CONTACT" | "BLOCKED" | "SELF") => person(ravi.userId, "ravi", "Ravi Example", { relation, chatId: relation === "CONTACT" ? ravi.chatId : null });
const showing = (relation: Parameters<typeof as>[0]) => ({ replies: [ok(LINK, { person: as(relation) })] });
const world = { replies: [[/\/invite-links\/[^/]+/, (a: { method: string }) => new Response(JSON.stringify({ person: as(a.method === "POST" ? "REQUESTED" : "NONE") }), { headers: { "content-type": "application/json" } })] as const] };

const meta = {
  title: "Sign-in and account/InvitedBy",
  component: InvitedBy,
  parameters: { world, docs: { description: { component: "An invite link opened by somebody signed in: the sender, with the one button that fits where you stand with them." } } },
  decorators: [width(460)],
  args: { token: "t".repeat(43), onChanged: fn() },
} satisfies Meta<typeof InvitedBy>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SendsAContactRequest: Story = {
  name: "Sends a contact request",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(args.onChanged).toHaveBeenCalled());
    await waitFor(() => expect(canvas.getByText(/Request sent/)).toBeVisible());
  },
};
export const TheyAskedFirst: Story = { parameters: { world: showing("INCOMING") } };
export const AlreadyAContact: Story = { parameters: { world: showing("CONTACT") } };
export const Blocked: Story = { parameters: { world: showing("BLOCKED") } };
export const YourOwnLink: Story = { parameters: { world: showing("SELF") } };
export const Reading: Story = { parameters: { world: { replies: [never(LINK)] } } };
export const NoLongerWorks: Story = { parameters: { world: { replies: [refused(LINK, "RESOURCE_NOT_FOUND", 404)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(LINK, "INTERNAL", 500)] } } };
