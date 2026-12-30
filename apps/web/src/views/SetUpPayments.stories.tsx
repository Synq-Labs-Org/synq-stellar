import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ADA, ago, ahead, contract, EVERYTHING, lost, never, ok, refused, TX, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { emailStarted, passkeyChallenge } from "../../.storybook/signin.ts";
import { asked, prompts, type Reply, type World } from "../../.storybook/world.ts";
import { SetUpPayments } from "./SetUpPayments.tsx";

const METHODS = /\/v1\/me\/login-methods$/;
const ACCOUNT = /\/v1\/account$/;
const QUOTE = /\/v1\/me\/activation$/;
const DEPLOY = /\/v1\/account\/deployment$/;
const key = (active = true) => ({ credentialId: "AQEBAQEBAQEBAQEBAQEBAQ", role: "OWNER", kind: "PLATFORM", active });
const methods = (over: object = {}) => ok(METHODS, {
  email: { id: uuid("4"), masked: "a•••@example.com", verifiedAt: ago(9000) }, wallets: [], passkeys: 0, confirmWith: ["EMAIL"], firstPasskeyReady: true, ...over,
});
const account = (over: object = {}) => ok(ACCOUNT, { smartAccount: null, passkeys: [], deployment: null, ...over });
const quote = (status = "GRANTED", payWithFirstPayment = false) => ok(QUOTE, {
  status, payWithFirstPayment, grant: status === "GRANTED" ? { source: "TESTNET_BUDGET", maxFeeStroops: "5000000", expiresAt: ahead(60) } : null,
});
const challenge = ok(/\/v1\/account\/passkeys\/challenge$/, passkeyChallenge());
const world = (...replies: Reply[]): World => ({ replies: [...replies, methods(), account(), quote(), challenge] });
/** A member with a passkey and no account yet, whose creation is answered as given. */
const creating = (answer: Reply, payWithFirstPayment = false): World => world(answer, methods({ passkeys: 1 }), account({ passkeys: [key()] }), quote("NEEDS_PAYER", payWithFirstPayment));

const meta = {
  title: "Sign-in and account/SetUpPayments",
  component: SetUpPayments,
  args: { userId: ADA, name: "Ada", welcome: false },
  parameters: { ...view(world(), 760), docs: { description: { component: "One button that makes the passkey and then the account on the ledger. A creation whose end is not known is asked about, never started again. Do not use it to add a later passkey; that is the account page." } } },
} satisfies Meta<typeof SetUpPayments>;

export default meta;
type Story = StoryObj<typeof meta>;

type Context = Parameters<NonNullable<Story["play"]>>[0];
const press = async ({ canvas, userEvent }: Context) => { await userEvent.click(await canvas.findByRole("button", { name: "Create wallet" })); };

export const Default: Story = {};
export const Welcome: Story = {
  args: { welcome: true, name: "Ada" },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Continue" }));
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Create wallet" })).toBeVisible());
  },
};
export const HowItWorks: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /How it works/ }));
    await waitFor(() => expect(canvas.getByText("The test budget")).toBeVisible());
  },
};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const ConfirmByCode: Story = {
  parameters: { world: world(methods({ firstPasskeyReady: false }), ok(/\/v1\/auth\/email\/start$/, emailStarted)) },
  play: async (context) => {
    await press(context);
    await waitFor(async () => expect(await context.canvas.findByText(/Code sent to a•••@example.com/)).toBeVisible());
  },
};
export const NoWayToConfirm: Story = {
  parameters: { world: world(methods({ firstPasskeyReady: false, confirmWith: [] })) },
  play: async (context) => { await press(context); await waitFor(async () => expect(await context.canvas.findByText(/No way to confirm/)).toBeVisible()); },
};
export const PasskeyRefused: Story = {
  parameters: { world: { ...world(), passkey: "refused" } },
  play: async (context) => {
    await press(context);
    await waitFor(async () => expect(await context.canvas.findByText("No passkey made. Try again.")).toBeVisible());
    await expect(asked.some((a) => a.path.endsWith("/deployment") || a.method === "POST" && a.path.endsWith("/activation"))).toBe(false);
  },
};
export const PasskeyPromptOpen: Story = {
  parameters: { world: { ...world(), passkey: "waits" } },
  play: async (context) => { await press(context); await waitFor(() => expect(prompts).toHaveLength(1)); },
};
export const BeingCreated: Story = {
  parameters: { world: world(methods({ passkeys: 1 }), account({ passkeys: [key()], deployment: { executionId: uuid("5"), transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX }, smartAccount: null } })) },
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Check on it" })).toBeEnabled(); },
};
/** Left during a creation and came back: it is asked about, not started again. */
export const NotKnown: Story = {
  parameters: { world: { ...world(methods({ passkeys: 1 }), account({ passkeys: [key()] })), local: { [`sync.wallet-creating.${ADA}`]: "1" } } },
};
export const NoAnswer: Story = {
  parameters: { world: creating(lost(DEPLOY)) },
  play: async (context) => { await press(context); await waitFor(async () => expect(await context.canvas.findByRole("button", { name: "Check on it" })).toBeVisible()); },
};
export const CannotBeCreatedNow: Story = {
  parameters: { world: creating(refused(DEPLOY, "SPONSOR_LOW", 409)) },
  play: async (context) => { await press(context); await waitFor(async () => expect(await context.canvas.findByText(/can't be created right now/)).toBeVisible()); },
};
export const FirstPaymentFinishesIt: Story = {
  parameters: { world: creating(refused(DEPLOY, "SPONSOR_LOW", 409), true) },
  play: async (context) => { await press(context); await waitFor(async () => expect(await context.canvas.findByText("Your first payment finishes the set-up.")).toBeVisible()); },
};
export const Ready: Story = { parameters: { world: world(methods({ passkeys: 1 }), account({ smartAccount: contract("A"), passkeys: [key()] })) } };
export const ReadyWithABackup: Story = { parameters: { world: world(methods({ passkeys: 2 }), account({ smartAccount: contract("A"), passkeys: [key(), key()] })) } };
export const BackupRefused: Story = {
  parameters: { world: { ...world(methods({ passkeys: 1 }), account({ smartAccount: contract("A"), passkeys: [key()] })), passkey: "refused" } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Add a backup passkey" }));
    await waitFor(async () => expect(await canvas.findByText("No passkey made. Try again.")).toBeVisible());
  },
};
