import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { ravi } from "../../.storybook/people.ts";
import { options, passkeyChallenge, session } from "../../.storybook/signin.ts";
import { asked, prompts } from "../../.storybook/world.ts";
import { Auth } from "./Auth.tsx";

const CHALLENGE = /\/v1\/auth\/challenge$/;
const passkeys = [ok(CHALLENGE, passkeyChallenge({ user: { id: "AAAA", name: "ada", displayName: "Ada Example" } })), ok(/\/v1\/auth\/verify$/, session)];
const world = { replies: [options(), ...passkeys] };
const legacy = { replies: [options(false, false), ok(/\/v1\/usernames\//, { status: "AVAILABLE" }), ...passkeys] };

const meta = {
  title: "Sign-in and account/Auth",
  component: Auth,
  parameters: { ...view(world, 760), docs: { story: { inline: false, iframeHeight: 760 }, description: { component: "The signed-out page: every way in that this server has switched on. Signing in makes no wallet." } } },
  args: { onSignedIn: fn(), notice: null, invite: null },
} satisfies Meta<typeof Auth>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SignsInWithAPasskey: Story = {
  name: "Signs in with a passkey",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Sign in with passkey" }));
    await waitFor(() => expect(args.onSignedIn).toHaveBeenCalled());
    await expect(prompts).toHaveLength(1);
  },
};
export const PasskeyRefused: Story = {
  parameters: { world: { ...world, passkey: "refused" } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Sign in with passkey" }));
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out/)).toBeVisible());
    await expect(args.onSignedIn).not.toHaveBeenCalled();
  },
};
export const ToEmailAndBack: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Continue with email" }));
    await waitFor(() => expect(canvas.getByRole("textbox", { name: "Email address" })).toBeVisible());
    await userEvent.click(canvas.getByRole("button", { name: "Back to all sign-in options" }));
    await waitFor(() => expect(canvas.getByRole("button", { name: "Continue with email" })).toBeVisible());
  },
};
export const LoadingOptions: Story = { parameters: { world: { replies: [never(/\/v1\/auth\/options$/)] } } };
export const OptionsNotRead: Story = { parameters: { world: { replies: [refused(/\/v1\/auth\/options$/, "INTERNAL", 500)] } } };
export const PasskeyOnlySignUp: Story = {
  parameters: { world: legacy },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: /username/i }), "ada");
    const next = canvas.getByRole("button", { name: "Continue" });
    await waitFor(() => expect(next).toBeEnabled(), { timeout: 3000 });
    await userEvent.click(next);
    await expect(canvas.getByRole("textbox", { name: "Display name" })).toHaveFocus();
    await userEvent.keyboard("Ada Example{Enter}");
    await waitFor(() => expect(args.onSignedIn).toHaveBeenCalled());
    await expect(asked.filter((a) => CHALLENGE.test(a.path))[0]!.body).toMatchObject({ purpose: "REGISTER", username: "ada" });
  },
};
export const DisplayNameKept: Story = {
  parameters: { world: { replies: [refused(CHALLENGE, "DISPLAY_NAME_RESERVED", 400), ...legacy.replies] } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.type(await canvas.findByRole("textbox", { name: /username/i }), "ada");
    const next = canvas.getByRole("button", { name: "Continue" });
    await waitFor(() => expect(next).toBeEnabled(), { timeout: 3000 });
    await userEvent.click(next);
    await userEvent.keyboard("Sync Support{Enter}");
    await waitFor(async () => expect(await canvas.findByText("This name is kept for Sync. Please choose another.")).toBeVisible());
    await expect(prompts).toHaveLength(0);
    await expect(args.onSignedIn).not.toHaveBeenCalled();
  },
};
export const WithAnInvite: Story = {
  args: { invite: "t".repeat(43) },
  parameters: { world: { replies: [...world.replies, ok(/\/invite-links\//, { person: ravi })] } },
};
export const DeadInvite: Story = {
  args: { invite: "t".repeat(43) },
  parameters: { world: { replies: [...world.replies, refused(/\/invite-links\//, "RESOURCE_NOT_FOUND", 404)] } },
};
export const SignedOutNotice: Story = { args: { notice: "You were signed out. Sign in again to go on." } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
