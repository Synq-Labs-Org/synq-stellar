import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PreparedOperation } from "@sync-stellar/schemas";
import { useState } from "react";
import { expect, fn, userEvent, waitFor } from "storybook/test";
import { ahead, contract, GROUP, ok, onePasskey, refused, SIGNED, TX } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { asked, prompts } from "../../.storybook/world.ts";
import type { Expected } from "../lib/approval.ts";
import { ApprovalReview } from "./ApprovalReview.tsx";

const pause = SIGNED.pause as unknown as PreparedOperation;
const expected: Expected = { kind: "PAUSE", groupId: GROUP, contracts: SIGNED.contracts, member: SIGNED.member };
const prepare = (over: Partial<PreparedOperation> = {}) => fn(async () => ({ ...pause, expiresAt: ahead(4), ...over }));
const result = (finality: "PENDING" | "CONFIRMED") => ({
  operationId: pause.operationId, groupId: GROUP, executionId: "44444444-4444-4444-8444-444444444444",
  transaction: { state: finality === "PENDING" ? "SUBMITTED" : "CONFIRMED", finality, txHash: TX, ...(finality === "CONFIRMED" ? { ledger: 6_397_600 } : {}) },
});
const SUBMIT = /\/v1\/operations\/[^/]+\/signature$/;

const meta = {
  title: "UI/ApprovalReview",
  component: ApprovalReview,
  parameters: {
    ...view({ replies: [onePasskey, ok(SUBMIT, result("PENDING"))] }, 900),
    layout: "padded",
    docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
      "The review before a passkey signs a group action: it shows the prepared request in full, rebuilds it from the signed bytes and refuses to sign when they differ or it has expired. Do not use it for payments from a person's own money (that is Approve)." } },
  },
  args: { expected, prepare: prepare(), onClose: fn() },
} satisfies Meta<typeof ApprovalReview>;

export default meta;
type Story = StoryObj<typeof meta>;

const sign = async (canvas: Parameters<NonNullable<Story["play"]>>[0]["canvas"]) => {
  const button = await canvas.findByRole("button", { name: "Sign with passkey" });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
};

export const Default: Story = {};
export const SignsOnceAndSendsOnce: Story = {
  name: "Signs once and sends once",
  play: async ({ canvas }) => {
    await sign(canvas);
    await waitFor(async () => expect(await canvas.findByText(/Follow it in Activity/)).toBeVisible());
    await expect(prompts).toHaveLength(1);
    await expect(asked.filter((a) => SUBMIT.test(a.path))).toHaveLength(1);
  },
};
/** Opened by a button, as in the app: the keyboard moves to the review's heading. */
export const TakesTheKeyboard: Story = {
  render: function Opened(args) {
    const [open, setOpen] = useState(false);
    return open ? <ApprovalReview {...args} onClose={() => { setOpen(false); args.onClose(); }} />
      : <button type="button" onClick={() => setOpen(true)}>Pause the group</button>;
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Pause the group" }));
    await expect(await canvas.findByRole("heading", { name: "Pause the group" })).toHaveFocus();
  },
};
export const Preparing: Story = { args: { prepare: fn(() => new Promise<PreparedOperation>(() => {})) } };
export const CouldNotPrepare: Story = {
  args: { prepare: fn(() => Promise.reject(new Error("no answer"))) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByRole("button", { name: "Try again" })).toBeVisible()); },
};
/** The signed bytes call something other than what was asked: the check runs and signing is blocked. */
export const CheckRefuses: Story = {
  args: { prepare: prepare({ ...(SIGNED.revoke as unknown as PreparedOperation), kind: "PAUSE", expiresAt: "2099-01-01T00:00:00.000Z" }) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText("Signing is blocked.")).toBeVisible());
    await expect(canvas.getByRole("button", { name: "Sign with passkey" })).toBeDisabled();
    await expect(prompts).toHaveLength(0);
  },
};
export const NamesAnotherContract: Story = {
  args: { prepare: prepare({ invocation: { ...pause.invocation, contract: contract("Z") } }) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("Signing is blocked.")).toBeVisible()); },
};
export const Expired: Story = {
  args: { prepare: prepare({ expiresAt: "2026-12-20T00:00:00.000Z" }) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Prepare a new request" })).toBeVisible());
    await expect(canvas.queryByRole("button", { name: "Sign with passkey" })).toBeNull();
  },
};
export const PasskeyRefused: Story = {
  parameters: { world: { passkey: "refused" } },
  play: async ({ canvas }) => {
    await sign(canvas);
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out. Nothing was sent/)).toBeVisible());
    await expect(asked.filter((a) => SUBMIT.test(a.path))).toHaveLength(0);
    await expect(canvas.getByRole("button", { name: "Sign with passkey" })).toBeEnabled();
  },
};
export const WaitingForThePasskey: Story = {
  parameters: { world: { passkey: "waits" } },
  play: async ({ canvas }) => {
    await sign(canvas);
    await expect(await canvas.findByRole("button", { name: "Waiting for passkey…" })).toBeDisabled();
    await expect(canvas.getByRole("button", { name: "Close" })).toBeDisabled();
  },
};
export const ServerRefused: Story = {
  parameters: { world: { replies: [onePasskey, refused(SUBMIT, "OPERATION_EXPIRED", 410)] } },
  play: async ({ canvas }) => {
    await sign(canvas);
    await waitFor(async () => expect(await canvas.findByText("OPERATION_EXPIRED")).toBeVisible());
  },
};
/** The answer was lost: never shown as failed, and asking again sends the same request with the same key. */
export const OutcomeNotKnown: Story = {
  parameters: { world: { replies: [onePasskey, [SUBMIT, () => Promise.reject(new TypeError("Failed to fetch"))]] } },
  play: async ({ canvas }) => {
    await sign(canvas);
    await userEvent.click(await canvas.findByRole("button", { name: "Ask for the result of this same request" }));
    await waitFor(() => expect(asked.filter((a) => SUBMIT.test(a.path))).toHaveLength(2));
    const [first, second] = asked.filter((a) => SUBMIT.test(a.path));
    await expect(second!.key).toBe(first!.key);
    await expect(second!.body).toEqual(first!.body);
    await expect(prompts).toHaveLength(1);
  },
};
export const Closing: Story = {
  play: async ({ args, canvas }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Not now" }));
    await expect(args.onClose).toHaveBeenCalled();
  },
};
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
