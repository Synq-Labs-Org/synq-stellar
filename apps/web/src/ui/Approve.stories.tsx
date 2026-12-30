import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, waitFor } from "storybook/test";
import { never, refused, SIGNED } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { paymentOf, paymentWorld, startedHere } from "../../.storybook/payments.ts";
import { asked, prompts } from "../../.storybook/world.ts";
import { Approve } from "./Approve.tsx";

const AUTHORISE = /\/authorizations$/;
const world = paymentWorld();

const meta = {
  title: "Wallet and payments/Approve",
  component: Approve,
  parameters: { ...view(world, 900), layout: "padded", docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
    "The only place a personal payment is approved: what leaves and arrives, what a signature covers, and no second approval while an earlier one can still land. Do not use it for group actions (that is ApprovalReview)." } } },
  beforeEach: startedHere(),
  args: { payment: paymentOf(), onDone: fn() },
} satisfies Meta<typeof Approve>;

export default meta;
type Story = StoryObj<typeof meta>;
type Canvas = Parameters<NonNullable<Story["play"]>>[0]["canvas"];

const approve = async (canvas: Canvas, name = "Approve with passkey") => {
  const button = await canvas.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
  await userEvent.click(button);
};

export const Default: Story = {};
export const ApprovesACheckedPaymentOnce: Story = {
  name: "Approves a checked payment once",
  play: async ({ args, canvas }) => {
    await expect(await canvas.findByText("Checked: matches what you entered")).toBeInTheDocument();
    await approve(canvas);
    await waitFor(() => expect(args.onDone).toHaveBeenCalled());
    await expect(prompts).toHaveLength(1);
    await expect(asked.filter((a) => AUTHORISE.test(a.path))).toHaveLength(1);
  },
};
export const Checking: Story = { parameters: { world: { ...world, replies: [never(/signing-payload$/), ...world.replies!] } } };
export const CouldNotPrepare: Story = { parameters: { world: { ...world, replies: [refused(/signing-payload$/, "INTERNAL", 500), ...world.replies!] } } };
export const EarlierAttemptNotSettled: Story = { parameters: { world: { ...world, replies: [refused(/signing-payload$/, "PAYMENT_PENDING", 409), ...world.replies!] } } };
/** The amount shown is not the amount in the bytes to be signed: the check runs and refuses. */
export const CheckRefuses: Story = {
  args: { payment: paymentOf({ amountAtoms: "990000000" }) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText("Signing is blocked.")).toBeVisible());
    await expect(canvas.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
    await expect(prompts).toHaveLength(0);
  },
};
export const LedgerNotReached: Story = { parameters: { world: { ...world, replies: [refused(/soroban-testnet/, "DOWN", 500), ...world.replies!] } } };
export const Expired: Story = {
  parameters: { world: { ...world, now: SIGNED.now + 600_000 } },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("expired")).toBeVisible()); },
};
export const Offline: Story = { parameters: { world: { ...world, offline: true } } };
export const PasskeyRefused: Story = {
  parameters: { world: { ...world, passkey: "refused" } },
  play: async ({ canvas }) => {
    await approve(canvas);
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out. Nothing was sent/)).toBeVisible());
    await expect(asked.filter((a) => AUTHORISE.test(a.path))).toHaveLength(0);
  },
};
export const WaitingForThePasskey: Story = {
  parameters: { world: { ...world, passkey: "waits" } },
  play: async ({ canvas }) => { await approve(canvas); await expect(await canvas.findByRole("button", { name: "Waiting for passkey…" })).toBeDisabled(); },
};
/** The answer was lost after signing: not shown as failed, and the same signature is asked about again. */
export const OutcomeNotKnown: Story = {
  parameters: { world: { ...world, replies: [[AUTHORISE, () => Promise.reject(new TypeError("Failed to fetch"))], ...world.replies!] } },
  play: async ({ canvas }) => {
    await approve(canvas);
    await userEvent.click(await canvas.findByRole("button", { name: "Ask for the result of this same payment" }));
    await waitFor(() => expect(asked.filter((a) => AUTHORISE.test(a.path))).toHaveLength(2));
    const [first, second] = asked.filter((a) => AUTHORISE.test(a.path));
    await expect(second!.body).toEqual(first!.body);
    await expect(prompts).toHaveLength(1);
  },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
