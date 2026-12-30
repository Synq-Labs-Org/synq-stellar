import type { Meta, StoryObj } from "@storybook/react-vite";
import type { PasskeyList } from "@sync-stellar/schemas";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, EVERYTHING, never, ok, refused, TX, uuid } from "../../.storybook/example.ts";
import { page, view } from "../../.storybook/frames.tsx";
import { passkey, passkeyList } from "../../.storybook/passkeys.ts";
import { passkeyChallenge, session } from "../../.storybook/signin.ts";
import { copied, prompts, type World } from "../../.storybook/world.ts";
import { Passkeys } from "./Passkeys.tsx";

const LIST = /\/v1\/account\/passkeys$/;
const world = (list: PasskeyList): World => ({ replies: [
  ok(LIST, list),
  ok(/\/v1\/account\/passkeys\/challenge$/, passkeyChallenge()),
  ok(/\/v1\/auth\/logout$/, { ok: true }),
] });
const change = (finality: "PENDING" | "FAILED", settledFromChain: "APPLIED" | "NOT_APPLIED" | null = null) => ({
  operationId: uuid("4"), executionId: uuid("5"), kind: "ADD_PASSKEY" as const, passkeyId: passkey(2).credentialId,
  signerCredentialId: passkey(1).credentialId, settledFromChain, cannotSettle: false,
  transaction: finality === "PENDING" ? { finality, state: "SUBMITTED" as const, txHash: TX } : { finality, state: "FAILED" as const, txHash: TX },
});
const withChange = (value: ReturnType<typeof change>): PasskeyList => ({ ...passkeyList(1), change: value });

const meta = {
  title: "Sign-in and account/Passkeys",
  component: Passkeys,
  args: { session: { ...session, user: { ...session.user, id: ADA } }, onSignOut: fn() },
  argTypes: { profile: { control: false } },
  parameters: { ...view(world(passkeyList(2)), 1000), docs: { description: { component: "The passkeys of an account as the ledger has them: add a second one or replace one. Each change is shown before it is signed. It cannot remove a passkey on its own, and it is not the place to manage email or wallet sign-in." } } },
  decorators: [page("account")],
} satisfies Meta<typeof Passkeys>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(LIST, "INTERNAL", 500)] } } };
export const NoWallet: Story = { parameters: { world: world({ smartAccount: null, passkeys: [], change: null }) } };
export const OnlyOne: Story = { parameters: { world: world(passkeyList(1)) } };
export const MadeButNotAdded: Story = { parameters: { world: world({ ...passkeyList(1), passkeys: [passkey(1), passkey(2, null)] }) } };
export const ARemovedOne: Story = { parameters: { world: world({ ...passkeyList(1), passkeys: [passkey(1), passkey(2, null, { removed: true, addable: false })] }) } };
export const ChangeNotKnown: Story = {
  parameters: { world: world(withChange(change("PENDING"))) },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText(/It is not known yet whether/)).toBeVisible()); },
};
export const ChangeFailed: Story = { parameters: { world: world(withChange(change("FAILED"))) } };
export const SettledFromTheRules: Story = { parameters: { world: world(withChange(change("PENDING", "NOT_APPLIED"))) } };
export const ReplaceChosen: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click((await canvas.findAllByRole("button", { name: "Replace" }))[1]!);
    await expect(canvas.getByRole("button", { name: "Make the new passkey" })).toBeEnabled();
  },
};
export const HalfReplaced: Story = { parameters: { world: world({ ...passkeyList(3), change: { ...change("PENDING"), transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 900 } } }) } };
export const NewPasskeyRefused: Story = {
  parameters: { world: { ...world(passkeyList(1)), passkey: "refused" } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Add a second passkey" }));
    await waitFor(async () => expect(await canvas.findByText(/cancelled or timed out/)).toBeVisible());
  },
};
export const NewPasskeyToApprove: Story = {
  parameters: { world: world(passkeyList(1)) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Add a second passkey" }));
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Approve with an existing passkey" })).toBeVisible());
    await expect(prompts[0]!.kind).toBe("create");
  },
};
export const CopyAndSignOut: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Copy address" }));
    await expect(copied).toHaveLength(1);
    await userEvent.click(canvas.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(args.onSignOut).toHaveBeenCalled());
  },
};
