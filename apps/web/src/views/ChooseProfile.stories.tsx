import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { ravi } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { ChooseProfile } from "./ChooseProfile.tsx";

const PROFILE = /\/v1\/me\/profile$/;
const NAMES = /\/v1\/usernames\//;
const profile = { userId: ADA, username: "ada", displayName: "Ada Example", photo: null };
const world = { replies: [ok(NAMES, { status: "AVAILABLE" }), ok(PROFILE, profile), ok(/\/logout$/, { ok: true })] };
const instead = (...first: typeof world.replies) => ({ replies: [...first, ...world.replies] });

const meta = {
  title: "Sign-in and account/ChooseProfile",
  component: ChooseProfile,
  parameters: { ...view(world, 760), docs: { story: { inline: false, iframeHeight: 760 }, description: { component: "The first screen after signing in by email or wallet with no profile yet: a username and a display name. It makes no wallet." } } },
  args: { invite: null, onComplete: fn(), onSignOut: fn() },
} satisfies Meta<typeof ChooseProfile>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = Parameters<NonNullable<Story["play"]>>[0];

const fill = async ({ canvas, userEvent }: Play) => {
  await userEvent.type(canvas.getByRole("textbox", { name: /username/i }), "ada");
  await userEvent.type(canvas.getByRole("textbox", { name: "Display name" }), "Ada Example");
  const go = canvas.getByRole("button", { name: "Continue to Sync" });
  await waitFor(() => expect(go).toBeEnabled(), { timeout: 3000 });
  await userEvent.click(go);
};

export const Default: Story = {};
export const SavesANameAndContinues: Story = {
  name: "Saves a name and continues",
  play: async (play) => { await fill(play); await waitFor(() => expect(play.args.onComplete).toHaveBeenCalled()); },
};
export const NameTaken: Story = {
  parameters: { world: instead(ok(NAMES, { status: "TAKEN" })) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: /username/i }), "ada");
    await waitFor(async () => expect(await canvas.findByText(/taken/i, {}, { timeout: 3000 })).toBeVisible());
    await expect(canvas.getByRole("button", { name: "Continue to Sync" })).toBeDisabled();
  },
};
export const TakenWhileSaving: Story = {
  parameters: { world: instead(refused(PROFILE, "USERNAME_TAKEN", 409)) },
  play: async (play) => {
    await fill(play);
    await waitFor(async () => expect(await play.canvas.findByRole("alert")).toBeVisible());
    await expect(play.canvas.getByRole("textbox", { name: /username/i })).toHaveFocus();
    await expect(play.args.onComplete).not.toHaveBeenCalled();
  },
};
export const DisplayNameKept: Story = {
  parameters: { world: instead(refused(PROFILE, "DISPLAY_NAME_RESERVED", 400)) },
  play: async (play) => {
    await fill(play);
    await waitFor(async () => expect(await play.canvas.findByText("This name is kept for Sync. Please choose another.")).toBeVisible());
    await expect(play.canvas.getByRole("textbox", { name: "Display name" })).toHaveFocus();
    await expect(play.args.onComplete).not.toHaveBeenCalled();
  },
};
export const Saving: Story = { parameters: { world: instead(never(PROFILE)) }, play: async (play) => { await fill(play); await expect(await play.canvas.findByRole("button", { name: "Saving…" })).toBeDisabled(); } };
export const WithAnInvite: Story = { args: { invite: "t".repeat(43) }, parameters: { world: instead(ok(/\/invite-links\//, { person: ravi })) } };
export const SignOut: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(args.onSignOut).toHaveBeenCalled());
    await expect(asked.filter((a) => /\/logout$/.test(a.path))).toHaveLength(1);
  },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
