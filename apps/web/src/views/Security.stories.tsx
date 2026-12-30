import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ago, ahead, EVERYTHING, never, ok, refused, uuid } from "../../.storybook/example.ts";
import { page, view } from "../../.storybook/frames.tsx";
import { loginMethods, passkeyChallenge } from "../../.storybook/signin.ts";
import { asked, prompts, type World } from "../../.storybook/world.ts";
import { OPEN } from "./closing/made-up.ts";
import { Security } from "./Security.tsx";

const current = { id: uuid("6"), method: "PASSKEY", platform: "Mac, Safari", createdAt: ago(60), expiresAt: ahead(600), current: true };
const other = { id: uuid("7"), method: "EMAIL", platform: null, createdAt: ago(900), expiresAt: ahead(60), current: false };
const world = (over: object = {}, sessions: object[] = [current, other]): World => ({
  replies: [
    ok(/\/v1\/me\/login-methods$/, loginMethods(over)),
    ok(/\/v1\/me\/closing$/, OPEN),
    ok(/\/v1\/me\/sessions$/, { sessions }),
    ok(/\/v1\/me\/sessions\/[^/]+$/, { ok: true }),
    ok(/\/v1\/auth\/logout-all$/, { ok: true }),
    ok(/\/v1\/auth\/step-up\/challenge$/, passkeyChallenge()),
  ],
});

const meta = {
  title: "Sign-in and account/Security",
  component: Security,
  args: { onSignOut: fn() },
  parameters: { ...view(world(), 900), docs: { description: { component: "How a member signs in and where they are signed in: email, outside wallets, passkeys and sessions. Every change needs a fresh proof. Do not use it to add or replace a passkey; that is the account page." } } },
  decorators: [page("account")],
} satisfies Meta<typeof Security>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
/** The only way in cannot be removed. */
export const OneWayIn: Story = {
  parameters: { world: world({ wallets: [], passkeys: 0, confirmWith: ["EMAIL"] }, [current]) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText(/last way to sign in cannot be removed/)).toBeVisible());
    await expect(canvas.getByRole("button", { name: "Remove email sign-in" })).toBeDisabled();
  },
};
export const NoEmail: Story = { parameters: { world: world({ email: null }) } };
export const AddingAnEmail: Story = {
  parameters: { world: world({ email: null }) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Add email" }));
    const field = canvas.getByLabelText("New email address");
    await userEvent.type(field, "ada");
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(canvas.getByText("Enter a valid email address.")).toBeVisible());
    await userEvent.type(field, "@example.com{Enter}");
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Confirm with passkey" })).toBeVisible());
  },
};
/** A passkey the member does not give ends the change; nothing is removed. */
export const RemovingPasskeyRefused: Story = {
  parameters: { world: { ...world(), passkey: "refused" } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Remove email sign-in" }));
    await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Confirm with passkey" }));
    await waitFor(() => expect(prompts).toHaveLength(1));
    await expect(asked.filter((a) => a.method === "DELETE")).toHaveLength(0);
  },
};
export const EndingASession: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "End session from unknown device" }));
    await userEvent.click(canvas.getByRole("button", { name: "End session" }));
    await waitFor(async () => expect(await canvas.findByText("Ended that session.")).toBeVisible());
    await expect(asked.find((a) => a.method === "DELETE")?.key).toBeTruthy();
  },
};
export const SigningOutEverywhere: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Sign out everywhere" }));
    await userEvent.click(canvas.getByRole("button", { name: "Sign out everywhere" }));
    await waitFor(() => expect(args.onSignOut).toHaveBeenCalled());
  },
};
