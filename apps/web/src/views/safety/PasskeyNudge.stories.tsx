import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import type { AddState, Made, Review } from "../../lib/passkey-add.ts";
import { PasskeyNudgeView } from "./PasskeyNudge.tsx";

const passkey = (id: string) => ({ credentialId: id, publicKey: "", role: "RECOVERY", ruleId: 1, active: true }) as never;
const made = { signer: passkey("q7Hd2kPaX0") } as unknown as Made;
const review = {
  operation: { summary: "Add a passkey to your account", expiresAt: "2026-12-30T12:00:00Z" },
  intent: { signer: passkey("q7Hd2kPaX0"), target: passkey("m3Ld9sQeR1") },
} as unknown as Review;

const meta = {
  title: "Safety/A second passkey", component: PasskeyNudgeView, parameters: { layout: "fullscreen" },
  args: { state: { at: "ask" } as AddState, onAdd: fn(), onApprove: fn(), onSign: fn(), onAccount: fn(), onLater: fn() },
} satisfies Meta<typeof PasskeyNudgeView>;

export default meta;
type Story = StoryObj<typeof meta>;

const says = (text: string, button?: string): NonNullable<Story["play"]> => async () => {
  await expect(await screen.findByRole("dialog")).toHaveTextContent(text);
  // The keyboard starts on the main act.
  if (button) await waitFor(() => expect(screen.getByRole("button", { name: button })).toHaveFocus());
};

export const Asked: Story = { play: says("nobody can restore your access", "Add a passkey") };
export const PutOff: Story = {
  play: async ({ args, userEvent }) => {
    await userEvent.click(await screen.findByRole("button", { name: "Later" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await expect(args.onLater).toHaveBeenCalledTimes(2);
    await expect(args.onAdd).not.toHaveBeenCalled();
  },
};
export const Waiting: Story = { args: { state: { at: "waiting" } }, play: says("Follow your device's prompt.") };
export const ToApprove: Story = { args: { state: { at: "approve", made } }, play: says("Now use the passkey you already have", "Approve with your passkey") };
export const ToSign: Story = { args: { state: { at: "review", review } }, play: says("Signed by", "Sign and add it") };
export const Confirming: Story = { args: { state: { at: "confirming" } }, play: says("Waiting for the network") };
export const NotMade: Story = { args: { state: { at: "failed" } }, play: says("Not made. You still have one passkey.", "Try again") };
export const SameDevice: Story = { args: { state: { at: "same" } }, play: says("already holds your passkey", "Try again") };
export const NotAddedYet: Story = { args: { state: { at: "unfinished", unknown: false } }, play: says("finish it on your account page", "Open your account") };
export const NotKnown: Story = { args: { state: { at: "unfinished", unknown: true } }, play: says("Nothing is sent again", "Open your account") };
export const Done: Story = { args: { state: { at: "done" } }, play: says("Lose one, the other still opens your account.", "Done") };
