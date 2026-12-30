import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { OPERATION, quote, wakeReplies, WALLET } from "../../../.storybook/wake.ts";
import { asked, prompts, type Reply } from "../../../.storybook/world.ts";
import { api } from "../../lib/api.ts";
import { signDigest } from "../../lib/signing.ts";
import type { WakeDeps } from "../../lib/wake-flow.ts";
import { WalletError } from "../../lib/walletAdapter.ts";
import { WakeHost } from "./WakeHost.tsx";
import { WakeSheet } from "./WakeSheet.tsx";

const QUOTE = /\/v1\/wake\/[^/]+$/;
const PAYMENT = /\/v1\/wake\/[^/]+\/payment$/;
const SUBMIT = /\/v1\/wake\/[^/]+\/payment\/submit$/;
const server = (...first: Reply[]) => view({ replies: [...first, ...wakeReplies()] });
const sent = (end: string) => asked.filter((a) => a.method === "POST" && a.path.endsWith(end));

/** A linked wallet that signs, or does not. */
const walletDeps = (says: "signs" | "refuses" | "unavailable" = "signs"): WakeDeps => ({
  api, sign: signDigest,
  wallet: async () => {
    if (says === "unavailable") throw new WalletError("UNAVAILABLE");
    return {
      connect: async () => ({ address: WALLET, networkPassphrase: "Test SDF Network ; September 2015" }),
      signTransaction: async () => { if (says === "refuses") throw new WalletError("REFUSED"); return "c2lnbmVk"; },
    } as never;
  },
});
const fromWallet = { asked: { passkey: false, wallet: WALLET } };

const meta = {
  title: "Safety/Waking, start to end",
  component: WakeSheet,
  subcomponents: { WakeHost },
  args: { operationId: OPERATION, onClose: fn() },
  argTypes: { deps: { control: false } },
  parameters: { ...server(), docs: { story: { inline: false, iframeHeight: 640 }, description: { component: "The sheet as it reads what waking costs, checks the bytes and sends once. The drawing alone is Safety/Wake old data." } } },
} satisfies Meta<typeof WakeSheet>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;
const says = async (text: string) => { await waitFor(async () => expect(await screen.findByRole("dialog")).toHaveTextContent(text)); };
const pay: Play = async ({ userEvent }) => { await userEvent.click(await screen.findByRole("button", { name: "Pay and continue" })); };

export const Default: Story = {};
export const PaysFromTheAccount: Story = {
  name: "Pays from the account and goes on",
  play: async (context) => {
    await says("0.0715928 XLM");
    await pay(context);
    await says("Now approve your step again.");
    await expect(prompts).toHaveLength(1);
    await expect(sent("/payment/submit")).toHaveLength(1);
    await context.userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(context.args.onClose).toHaveBeenCalledTimes(1);
  },
};
export const PasskeyClosed: Story = {
  parameters: view({ replies: wakeReplies(), passkey: "refused" }),
  play: async (context) => {
    await pay(context);
    await says("Nothing was sent.");
    await expect(sent("/payment/submit")).toHaveLength(0);
    await expect(screen.getByRole("button", { name: "Pay and continue" })).toBeEnabled();
  },
};
export const WaitingOnTheNetwork: Story = {
  parameters: server(never(SUBMIT)),
  play: async (context) => {
    await pay(context);
    await expect(await screen.findByRole("button", { name: "Waiting for the network…" })).toBeDisabled();
    await context.userEvent.keyboard("{Escape}");
    await expect(context.args.onClose).not.toHaveBeenCalled();
  },
};
export const AnswerLost: Story = {
  parameters: server([SUBMIT, () => Promise.reject(new TypeError("Failed to fetch"))]),
  play: async (context) => {
    await pay(context);
    await says("We don't know yet");
    await expect(screen.queryByRole("button", { name: "Pay and continue" })).toBeNull();
    await expect(sent("/payment/submit")).toHaveLength(1);
  },
};
export const EarlierTryStillPending: Story = {
  parameters: server(ok(QUOTE, quote({ pending: "a".repeat(64) }))),
  play: async () => { await says("We don't know yet"); await expect(sent("/payment")).toHaveLength(0); },
};
export const NotTaken: Story = {
  parameters: view({ replies: wakeReplies({ result: "FAILED" }) }),
  play: async (context) => { await pay(context); await says("You were not charged for waking it."); },
};
export const CostWentUp: Story = {
  parameters: server(refused(SUBMIT, "FEE_CEILING_EXCEEDED", 409)),
  play: async (context) => { await pay(context); await says("The cost went up. Nothing was paid."); },
};
export const NotEnoughXlm: Story = {
  parameters: server(refused(PAYMENT, "NOT_ENOUGH_FUNDS", 409)),
  play: async (context) => {
    await says("You need 0.0565928 XLM more");
    await context.userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(asked.filter((a) => a.path === `/v1/wake/${OPERATION}`)).toHaveLength(2));
  },
};
export const AlreadyAwake: Story = { parameters: server(ok(QUOTE, quote({ needed: false }))), play: async () => { await says("nothing to pay"); } };
export const CostLoading: Story = { parameters: server(never(QUOTE)), play: async () => { await says("Reading what it costs"); } };
export const CostNotRead: Story = {
  parameters: server(refused(QUOTE, "INTERNAL", 500)),
  play: async () => { await expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible(); },
};
export const Offline: Story = {
  parameters: view({ offline: true, replies: [[QUOTE, () => Promise.reject(new TypeError("Failed to fetch"))]] }),
  play: async () => { await expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible(); },
};

export const PaysFromALinkedWallet: Story = {
  args: { deps: walletDeps() },
  parameters: view({ replies: wakeReplies(fromWallet) }),
  play: async (context) => {
    await says("Your linked wallet");
    await pay(context);
    await says("Now approve your step again.");
    await expect(sent("/wallet/submit")).toHaveLength(1);
  },
};
export const WalletSaysNo: Story = {
  args: { deps: walletDeps("refuses") },
  parameters: view({ replies: wakeReplies(fromWallet) }),
  play: async (context) => {
    await pay(context);
    await says("The wallet did not sign. Nothing was sent.");
    await expect(sent("/wallet/submit")).toHaveLength(0);
  },
};
/** A phone, or a browser with no wallet in it. */
export const NoWalletInThisBrowser: Story = {
  args: { deps: walletDeps("unavailable") },
  parameters: view({ replies: wakeReplies(fromWallet) }),
  play: async (context) => { await pay(context); await says("phone wallets are not supported yet"); },
};
export const WalletStillPaidTheFee: Story = {
  args: { deps: walletDeps() },
  parameters: view({ replies: wakeReplies({ ...fromWallet, result: "FAILED" }) }),
  play: async (context) => { await pay(context); await says("may still have paid"); },
};

/** The host is nothing until a step is refused because what it needs is archived. */
export const OpensWhenAStepIsRefused: Story = {
  name: "Opens when a step is refused",
  render: () => <WakeHost />,
  parameters: server(refused(/\/v1\/payment-intents\/[^/]+$/, "RESTORE_NEEDED", 409)),
  play: async ({ userEvent }) => {
    await expect(screen.queryByRole("dialog")).toBeNull();
    await api("payment", { params: { id: OPERATION } }).catch(() => {});
    await says("0.0715928 XLM");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await expect(screen.queryByRole("dialog")).toBeNull();
  },
};
export const OnPhone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
