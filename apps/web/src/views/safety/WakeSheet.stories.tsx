import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen } from "storybook/test";
import type { Offer } from "../../lib/wake-flow.ts";
import { REFUSED_WALLET } from "../../lib/wake-flow.ts";
import { WakeView } from "./WakeSheet.tsx";

/** Only the figures are read by the view. */
const account = { from: "account", asset: "XLM", atoms: "715928" } as Offer;
const wallet = { from: "wallet", asset: "XLM", atoms: "175064" } as Offer;
const usdc = { from: "account", asset: "USDC", atoms: "143186" } as Offer;

const meta = {
  title: "Safety/Wake old data",
  component: WakeView,
  args: { state: { at: "loading" }, onPay: fn(), onCheck: fn(), onClose: fn() },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof WakeView>;

export default meta;
type Story = StoryObj<typeof meta>;
const says = (text: string | RegExp): NonNullable<Story["play"]> => async () => { await expect(await screen.findByRole("dialog")).toHaveTextContent(text); };

export const CostLoading: Story = { play: says("Reading what it costs") };
export const Ready: Story = {
  args: { state: { at: "ready", offer: account } },
  play: async ({ args, userEvent }) => {
    await expect(await screen.findByRole("dialog")).toHaveTextContent("0.0715928 XLM");
    await userEvent.click(screen.getByRole("button", { name: "Pay and continue" }));
    await expect(args.onPay).toHaveBeenCalledTimes(1);
  },
};
export const FromALinkedWallet: Story = { args: { state: { at: "ready", offer: wallet } }, play: says("Your linked wallet") };
export const InUsdc: Story = { args: { state: { at: "ready", offer: usdc } }, play: says("1 USDC") };
export const CostWentUp: Story = { args: { state: { at: "ready", offer: account, rose: true } }, play: says("The cost went up. Nothing was paid.") };
export const PasskeyClosed: Story = { args: { state: { at: "ready", offer: account, problem: "The passkey was not used. Nothing was sent." } }, play: says("Nothing was sent") };
export const NotEnoughXlm: Story = { args: { state: { at: "short", missing: "565928" } }, play: says("You need 0.0565928 XLM more") };
export const WaitingOnTheNetwork: Story = {
  args: { state: { at: "waiting", offer: account } },
  play: async () => { await expect(await screen.findByRole("button", { name: "Waiting for the network…" })).toBeDisabled(); },
};
export const Uncertain: Story = {
  args: { state: { at: "uncertain" } },
  play: async () => {
    await expect(await screen.findByRole("dialog")).toHaveTextContent("We don't know yet");
    await expect(screen.queryByRole("button", { name: "Pay and continue" })).toBeNull();
  },
};
export const Done: Story = { args: { state: { at: "done" } }, play: says("approve your step again") };
export const Failed: Story = { args: { state: { at: "failed", why: "The network did not take it, and the data is still asleep. You were not charged for waking it." } }, play: says("still asleep") };
export const FailedFromWallet: Story = { args: { state: { at: "failed", why: REFUSED_WALLET } }, play: says("may still have paid") };
export const AlreadyAwake: Story = { args: { state: { at: "awake" } }, play: says("nothing to pay") };
