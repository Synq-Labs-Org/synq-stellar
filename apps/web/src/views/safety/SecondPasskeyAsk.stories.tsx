import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, waitFor } from "storybook/test";
import { ADA, HASH, never, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { ACCOUNT } from "../../../.storybook/money.ts";
import { passkey } from "../../../.storybook/passkeys.ts";
import { asked, type Reply } from "../../../.storybook/world.ts";
import { ApiFailure } from "../../lib/api.ts";
import type { AddDeps } from "../../lib/passkey-add.ts";
import { fromBase64Url, toBase64Url } from "../../lib/signing.ts";
import { PasskeyNudge } from "./PasskeyNudge.tsx";

const ACCOUNT_READ = /\/v1\/account$/;
const BALANCES = /\/v1\/me\/balances$/;
const account = (count: number): Reply => ok(ACCOUNT_READ, { smartAccount: ACCOUNT, passkeys: Array.from({ length: count }, (_, i) => passkey(i + 1)), deployment: null });
const holds = (xlm: string): Reply => ok(BALANCES, { networkId: HASH, wallets: [], account: { address: ACCOUNT, deployed: true, balances: [{ asset: "XLM", atoms: xlm }] } });
const server = (...first: Reply[]) => view({ replies: [...first, account(1), holds("500000000")] });

const owner = passkey(1);
const added = passkey(2, null);
const named = (name: string) => Object.assign(new Error(name), { name });
const forever = <T,>() => new Promise<T>(() => {});

/** The server and the device of the steps, stood in. The change is read and shown here; nothing is really signed. */
function steps({ answers = {}, device = {} }: { answers?: Record<string, unknown>; device?: Partial<AddDeps> } = {}): AddDeps {
  let onAccount = false;
  const said: Record<string, unknown> = {
    passkeys: () => ({ smartAccount: ACCOUNT, passkeys: [owner, onAccount ? passkey(2) : added] }),
    passkeyChallenge: {}, passkeyVerify: added,
    // What the app checks before anything is signed: whose account, which change, and which passkey would sign.
    addRecovery: {
      operationId: "o", summary: "Add a passkey to your account", expiresAt: "2026-12-30T12:00:00Z", kind: "ADD_PASSKEY", function: "add_context_rule",
      contract: ACCOUNT, credentialId: owner.credentialId, allowCredentials: [{ type: "public-key", id: toBase64Url(fromBase64Url(owner.credentialId)) }],
      authorization: { contextRuleIds: [0] },
    },
    submitAccountSignature: () => { onAccount = true; return {}; },
    ...answers,
  };
  // Before the new one is made, the account has only the one.
  let read = 0;
  const api = (async (name: string) => {
    const answer = name === "passkeys" && !read++ ? { smartAccount: ACCOUNT, passkeys: [owner] } : said[name];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? (answer as () => unknown)() : answer;
  }) as never;
  return {
    api, wait: async () => {},
    register: async () => ({ challengeId: "c", credential: { type: "REGISTRATION", credentialId: added.credentialId, clientDataJSON: "AA", attestationObject: "AA" } }) as never,
    approve: async () => ({}) as never, sign: async () => ({}) as never, ...device,
  };
}

const meta = {
  title: "Safety/Asking for a second passkey",
  component: PasskeyNudge,
  args: { userId: ADA, groups: 1, deps: steps() },
  argTypes: { deps: { control: false } },
  parameters: { ...server(), docs: { story: { inline: false, iframeHeight: 640 }, description: { component: "Asks for a second passkey once there is something to lose. It blocks nothing and can always be closed." } } },
} satisfies Meta<typeof PasskeyNudge>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialog = () => screen.findByRole("dialog");
const press = async (userEvent: Parameters<NonNullable<Story["play"]>>[0]["userEvent"], name: string) => userEvent.click(await screen.findByRole("button", { name }));
const says = async (text: string) => { await waitFor(async () => expect(await dialog()).toHaveTextContent(text)); };
/** Read and answered, and still nothing is asked. */
const silent: NonNullable<Story["play"]> = async () => {
  await waitFor(() => expect(asked.filter((a) => a.method === "GET").length).toBeGreaterThanOrEqual(2));
  await new Promise((done) => setTimeout(done, 100));
  await expect(screen.queryByRole("dialog")).toBeNull();
};

export const Default: Story = {};
export const AddsTheSecondPasskey: Story = {
  name: "Adds the second passkey, one step at a time",
  args: { deps: steps() },
  play: async ({ userEvent }) => {
    await press(userEvent, "Add a passkey");
    await press(userEvent, "Approve with your passkey");
    await says("Signed by");
    await press(userEvent, "Sign and add it");
    await says("Lose one, the other still opens your account.");
    await press(userEvent, "Done");
    await expect(screen.queryByRole("dialog")).toBeNull();
  },
};
export const PutOffAndRemembered: Story = {
  play: async ({ userEvent }) => {
    await press(userEvent, "Later");
    await expect(screen.queryByRole("dialog")).toBeNull();
    await expect(localStorage.getItem(`sync-second-passkey-later:${ADA}`)).toContain("500000000");
  },
};
export const WaitingForTheDevice: Story = {
  args: { deps: steps({ device: { register: () => forever() } }) },
  play: async ({ userEvent }) => { await press(userEvent, "Add a passkey"); await says("Follow your device's prompt."); },
};
export const DeviceAlreadyHoldsIt: Story = {
  args: { deps: steps({ device: { register: async () => { throw named("InvalidStateError"); } } }) },
  play: async ({ userEvent }) => { await press(userEvent, "Add a passkey"); await says("already holds your passkey"); },
};
export const NotMade: Story = {
  args: { deps: steps({ device: { register: async () => { throw named("NotAllowedError"); } } }) },
  play: async ({ userEvent }) => { await press(userEvent, "Add a passkey"); await says("Not made. You still have one passkey."); },
};
export const ApprovalCancelled: Story = {
  args: { deps: steps({ device: { approve: async () => { throw named("NotAllowedError"); } } }) },
  play: async ({ userEvent }) => {
    await press(userEvent, "Add a passkey");
    await press(userEvent, "Approve with your passkey");
    await says("cancelled or timed out");
    await expect(screen.getByRole("button", { name: "Approve with your passkey" })).toBeEnabled();
  },
};
export const ChangeNotPrepared: Story = {
  args: { deps: steps({ answers: { addRecovery: new ApiFailure("RATE_LIMITED", 429) } }) },
  play: async ({ userEvent }) => {
    await press(userEvent, "Add a passkey");
    await press(userEvent, "Approve with your passkey");
    await says("Not added yet.");
    await press(userEvent, "Open your account");
    await expect(location.hash).toBe("#/account");
  },
};
export const WaitingForTheNetwork: Story = {
  args: { deps: steps({ answers: { submitAccountSignature: () => forever() } }) },
  play: async ({ userEvent }) => {
    await press(userEvent, "Add a passkey");
    await press(userEvent, "Approve with your passkey");
    await press(userEvent, "Sign and add it");
    await says("Waiting for the network to confirm it.");
  },
};
export const AnswerLost: Story = {
  args: { deps: steps({ answers: { submitAccountSignature: new ApiFailure("NETWORK") } }) },
  play: async ({ userEvent }) => {
    await press(userEvent, "Add a passkey");
    await press(userEvent, "Approve with your passkey");
    await press(userEvent, "Sign and add it");
    await says("Nothing is sent again");
  },
};
export const AlreadyHasTwo: Story = { parameters: server(account(2)), play: silent };
export const NothingToLoseYet: Story = { args: { groups: 0 }, parameters: server(holds("0")), play: silent };
export const PutOffEarlier: Story = {
  parameters: view({ replies: [account(1), holds("500000000")], local: { [`sync-second-passkey-later:${ADA}`]: JSON.stringify({ atoms: { XLM: "500000000" }, groups: 1 }) } }),
  play: silent,
};
export const AsksAgainWhenThereIsMore: Story = {
  parameters: view({ replies: [account(1), holds("900000000")], local: { [`sync-second-passkey-later:${ADA}`]: JSON.stringify({ atoms: { XLM: "500000000" }, groups: 1 }) } }),
  play: async () => { await says("A second passkey"); },
};
export const StillReading: Story = {
  parameters: server(never(BALANCES)),
  play: async () => { await expect(screen.queryByRole("dialog")).toBeNull(); },
};
export const AccountNotRead: Story = { parameters: server(refused(ACCOUNT_READ, "INTERNAL", 500)), play: silent };
export const OnPhone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
