import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ok, refused } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { emailStarted, loginMethods, passkeyChallenge, walletChallenge } from "../../.storybook/signin.ts";
import { asked, prompts } from "../../.storybook/world.ts";
import { ConfirmChange } from "./ConfirmChange.tsx";

const CHALLENGE = /\/step-up\/challenge$/;
const VERIFY = /\/step-up\/verify$/;
const world = { replies: [ok(CHALLENGE, passkeyChallenge()), ok(VERIFY, { ok: true }), ok(/\/email\/start$/, emailStarted), walletChallenge(), ok(/\/me\/login-methods$/, loginMethods())] };

const meta = {
  title: "Sign-in and account/ConfirmChange",
  component: ConfirmChange,
  parameters: { world, docs: { description: { component:
    "Fresh proof before one change to how a member signs in, by whatever the server allows. It is good for that change only; it is not a sign-in." } } },
  decorators: [width(480)],
  args: { step: { action: "REMOVE_METHOD", methodId: "22222222-2222-4222-8222-222222222222" } as never, confirmWith: ["PASSKEY", "EMAIL"], onConfirmed: fn(), onCancel: fn() },
  argTypes: { step: { control: false } },
} satisfies Meta<typeof ConfirmChange>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ConfirmsWithAPasskeyOnce: Story = {
  name: "Confirms with a passkey once",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Confirm with passkey" }));
    await waitFor(() => expect(args.onConfirmed).toHaveBeenCalled());
    await expect(prompts).toHaveLength(1);
    await expect(asked.filter((a) => VERIFY.test(a.path))).toHaveLength(1);
  },
};
export const PasskeyRefused: Story = {
  parameters: { world: { ...world, passkey: "refused" } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Confirm with passkey" }));
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out/)).toBeVisible());
    await expect(args.onConfirmed).not.toHaveBeenCalled();
  },
};
export const ChoosingEmail: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Send a code to your email" }));
    await userEvent.click(canvas.getByRole("button", { name: "Send code" }));
    await waitFor(async () => expect(await canvas.findByRole("textbox", { name: "Six-digit code" })).toBeVisible());
  },
};
export const ServerRefused: Story = {
  parameters: { world: { replies: [refused(CHALLENGE, "STEP_UP_REQUIRED", 403)] } },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Confirm with passkey" })); await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible()); },
};
export const WalletOnly: Story = { args: { confirmWith: ["WALLET"] } };
export const NoWay: Story = { args: { confirmWith: [] } };
export const NoWayForABusiness: Story = { args: { confirmWith: [], step: { action: "BUSINESS_ROLES" } as never } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
