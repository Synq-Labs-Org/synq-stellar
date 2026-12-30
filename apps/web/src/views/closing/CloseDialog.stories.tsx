import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import { lost, never, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { passkeyChallenge } from "../../../.storybook/signin.ts";
import type { Asked, World } from "../../../.storybook/world.ts";
import { json } from "../../../test/helpers.ts";
import { CloseDialog } from "./CloseDialog.tsx";
import * as made from "./made-up.ts";

const CHECK = /\/closing\/check$/;
const ASK = /\/v1\/me\/closing$/;
const proof = [ok(/step-up\/challenge$/, passkeyChallenge()), ok(/step-up\/verify$/, { ok: true })] as const;
const world = (check: object = made.EMPTY, ...more: NonNullable<World["replies"]>): World => ({ replies: [ok(CHECK, check), ...more, ...proof] });

const meta = {
  title: "Closing/Close dialog",
  component: CloseDialog,
  args: { confirmWith: ["PASSKEY"], passkeyTooNew: false, onAsked: fn(), onClose: fn() },
  parameters: { ...view(world()), docs: { description: { component: "What is still open, what closing does, and the proof that asks for it." } } },
} satisfies Meta<typeof CloseDialog>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const tick: Play = async ({ userEvent }) => {
  for (const box of await screen.findAllByRole("checkbox")) await userEvent.click(box);
};
const approve: Play = async (context) => {
  await tick(context);
  await context.userEvent.click(screen.getByRole("button", { name: "Approve with passkey" }));
};
const says = (text: RegExp): Play => async (context) => {
  await approve(context);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text));
};

export const Default: Story = {};
export const Checking: Story = { parameters: { world: { replies: [never(CHECK)] } } };
export const LedgerUnread: Story = { parameters: { world: { replies: [refused(CHECK, "READ_UNAVAILABLE", 503)] } } };
export const StillOpen: Story = { parameters: { world: world(made.EVERYTHING_OPEN) } };
export const GoalsThatPayYou: Story = { parameters: { world: world(made.GOALS_STOP) }, play: async () => {
  await expect(await screen.findByText(/Cabin in March pays you\. It will stop taking money/)).toBeVisible();
} };
export const DustLeftBehind: Story = { parameters: { world: world(made.LEFTOVER) } };
export const Ready: Story = { play: tick };
export const PasskeyTooNew: Story = { args: { passkeyTooNew: true }, play: tick };
export const NoWayToConfirm: Story = { args: { confirmWith: [] }, play: tick };
export const Offline: Story = { parameters: { world: { offline: true, ...world() } } };
export const Sending: Story = {
  parameters: { world: world(made.EMPTY, never(ASK)) },
  play: async (context) => { await approve(context); await expect(await screen.findByText("Asking…")).toBeVisible(); },
};
export const Asked_: Story = {
  name: "Asked",
  parameters: { world: world(made.EMPTY, ok(ASK, { status: made.WAITING, check: null })) },
  play: async (context) => { await approve(context); await waitFor(() => expect(context.args.onAsked).toHaveBeenCalled()); },
};
export const SomethingArrivedMeanwhile: Story = {
  parameters: { world: world(made.EMPTY, ok(ASK, { status: made.OPEN, check: made.EVERYTHING_OPEN })) },
  play: async (context) => { await approve(context); await expect(await screen.findByRole("button", { name: "Check again" })).toBeVisible(); },
};
export const PasskeyRefused: Story = { parameters: { world: { ...world(), passkey: "refused" } }, play: says(/Not approved/) };
export const Refused: Story = { parameters: { world: world(made.EMPTY, refused(ASK, "CONFIRMATION_REQUIRED", 403)) }, play: says(/Confirm that it is you/) };
export const AnswerLost: Story = { parameters: { world: world(made.EMPTY, lost(ASK)) }, play: says(/could not tell/) };
export const LookedUpAfterALostAnswer: Story = {
  parameters: { world: world(made.EMPTY, [ASK, (asked: Asked) => (asked.method === "GET" ? json(made.WAITING) : Promise.reject(new TypeError("Failed to fetch")))]) },
  play: async (context) => {
    await approve(context);
    await context.userEvent.click(await screen.findByRole("button", { name: "Look again" }));
    await waitFor(() => expect(context.args.onAsked).toHaveBeenCalled());
  },
};
export const ConfirmedByEmail: Story = {
  args: { confirmWith: ["EMAIL"] },
  play: async (context) => {
    await tick(context);
    await context.userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(await screen.findByText(/close your account/)).toBeVisible();
  },
};
