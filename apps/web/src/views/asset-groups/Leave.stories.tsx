import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, waitFor } from "storybook/test";
import type { ReadPool } from "./StuckPools.tsx";
import { lost, ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import * as made from "../group/money-tab/story-data/world.tsx";
import { Leave } from "./Leave.tsx";

const meta = {
  title: "Groups/Money/Take out",
  component: Leave,
  args: { where: made.where(), balances: made.balances(), holders: null, onClose: fn() },
  parameters: { ...view(made.world(), 900), docs: { description: { component: "Taking money out, in a side sheet. Its way out never depends on anything optional." } } },
  beforeEach: () => made.pinned(),
} satisfies Meta<typeof Leave>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const toReview: Play = async ({ userEvent }) => {
  await screen.findByText("You get about");
  await userEvent.click(screen.getByRole("button", { name: "Review" }));
  const approve = await screen.findByRole("button", { name: "Approve with passkey" });
  await waitFor(() => expect(approve).toBeEnabled());
};
const toSent: Play = async (context) => {
  await toReview(context);
  await context.userEvent.click(screen.getByRole("button", { name: "Approve with passkey" }));
};

export const Half: Story = {};
export const All: Story = {
  parameters: { world: made.world({ first: [ok(/\/exit-preview/, { sharesAtoms: "400000000", claim: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" } })] }) },
  play: async ({ userEvent }) => { await userEvent.click(await screen.findByRole("radio", { name: "All" })); },
};
export const MoreOptions: Story = { play: async ({ userEvent }) => { await userEvent.click(await screen.findByRole("button", { name: "More options" })); } };
/** The cash nearly all set aside, so that it does not cover the member's part. */
const short = () => made.balances({ assets: made.balances().assets.map((a) => (a.asset === "USDC" ? { ...a, reservedExitAtoms: "2500000000" } : a)) });
const giving: Play = async ({ userEvent }) => {
  await userEvent.click(await screen.findByRole("button", { name: "More options" }));
  await userEvent.click(screen.getByRole("button", { name: "Give up a stuck part" }));
  for (const box of screen.queryAllByRole("checkbox")) await expect(box).not.toBeChecked();
};
const reads = (state: ReturnType<ReadPool>): ReadPool => () => state;
export const GivingThatPartUp: Story = {
  args: { balances: short() },
  play: async (context) => {
    await giving(context);
    await expect(screen.getByText("Not known whether it can pay")).toBeVisible();
    await expect(screen.getByRole("checkbox", { name: /in lending pool/ })).toBeVisible();
  },
};
export const CashCoversYourPart: Story = {
  play: async (context) => {
    await screen.findByText("You get about");
    await giving(context);
    await expect(screen.getByText("The group's cash covers your part, so there is nothing to give up.")).toBeVisible();
    await expect(screen.queryByRole("checkbox", { name: /in lending pool/ })).toBeNull();
  },
};
export const PoolCannotPay: Story = {
  args: { balances: short(), poolState: reads("cannot") },
  play: async (context) => {
    await giving(context);
    await expect(screen.getByText("Can't pay all of it now")).toBeVisible();
  },
};
const fact = (state: "CAN" | "CANNOT" | "NOT_KNOWN", over: object = {}) => ({
  pool: made.signed.pool, asset: "USDC", state, positionAtoms: "1200000000", freeAtoms: "300000000", partAtoms: "200000000", ...over,
});
const facts = (pool: ReturnType<typeof fact>) => ok(/\/pool-facts/, {
  groupId: made.where().groupId, ledger: 1234, time: new Date().toISOString(), totalShares: "2000000000",
  me: { sharesAtoms: "400000000", lockedSharesAtoms: "0" },
  coins: [{ asset: "USDC", cashAtoms: "2600000000", reservedExitAtoms: "2500000000" }, { asset: "XLM", cashAtoms: "24000000000", reservedExitAtoms: "0" }],
  pools: [pool],
});
const unread = fact("NOT_KNOWN", { positionAtoms: null, freeAtoms: null, partAtoms: null });
/** A pool that stopped answering takes the balances and the preview with it. The way out does not go. */
export const PoolStoppedAnswering: Story = {
  args: { balances: null },
  parameters: { world: made.world({ first: [facts(unread), refused(/\/exit-preview/, "READ_UNAVAILABLE", 503)] }) },
  play: async (context) => {
    await screen.findByText("of your share");
    await giving(context);
    await context.userEvent.click(await screen.findByRole("checkbox", { name: /in lending pool/ }));
    await expect(await screen.findByText("You get about")).toBeVisible();
  },
};
export const PoolReadCannot: Story = {
  args: { balances: short() },
  parameters: { world: made.world({ first: [facts(fact("CANNOT"))] }) },
  play: async (context) => {
    await screen.findByText("You get about");
    await giving(context);
    await expect(await screen.findByText(/It can let go of about 30 USDC now/)).toBeVisible();
  },
};
export const PoolCanGivenUpAnyway: Story = {
  args: { balances: short() },
  parameters: { world: made.world({ first: [facts(fact("CAN"))] }) },
  play: async (context) => {
    await screen.findByText("You get about");
    await giving(context);
    await context.userEvent.click(await screen.findByRole("button", { name: "It failed, or I want to give up a part anyway" }));
    await expect(screen.getByRole("checkbox", { name: /in lending pool/ })).not.toBeChecked();
  },
};
export const NoPoolIsStuck: Story = {
  args: { balances: short(), poolState: reads("can") },
  play: async (context) => {
    await giving(context);
    await expect(screen.getByText("No lending pool is stuck, so there is nothing to give up.")).toBeVisible();
    await expect(screen.queryByRole("checkbox", { name: /in lending pool/ })).toBeNull();
  },
};
export const NothingInAPool: Story = {
  args: { balances: made.balances({ positions: [] }) },
  play: async (context) => {
    await giving(context);
    await expect(screen.getByText(/nothing in a lending pool/)).toBeVisible();
  },
};
export const PoolsCannotBeRead: Story = {
  args: { balances: null },
  play: async (context) => {
    await giving(context);
    await expect(screen.getByText("The lending pools cannot be read just now.")).toBeVisible();
  },
};
export const CoinThatCannotBeSent: Story = {
  play: async ({ userEvent }) => {
    await userEvent.click(await screen.findByRole("button", { name: "More options" }));
    await userEvent.click(screen.getByText("If a coin itself can't be sent"));
    await expect(screen.getByRole("checkbox", { name: "Give up your part of all the XLM cash" })).not.toBeChecked();
  },
};
export const ReviewGivingAPoolUp: Story = {
  args: { balances: short() },
  parameters: { world: made.world({ first: [ok(/\/exits$/, made.signed.exitGiving)] }) },
  play: async (context) => {
    await giving(context);
    await context.userEvent.click(screen.getByRole("checkbox", { name: /in lending pool/ }));
    await toReview(context);
    await expect(screen.getByText(/about 36 USDC/)).toBeVisible();
  },
};
let changing: ReturnType<ReadPool> = "cannot";
export const PoolChangedBeforeSigning: Story = {
  args: { balances: short(), poolState: () => changing },
  play: async (context) => {
    changing = "cannot";
    await giving(context);
    await context.userEvent.click(screen.getByRole("checkbox", { name: /in lending pool/ }));
    await screen.findByText("You get about");
    changing = "can";
    await context.userEvent.click(screen.getByRole("button", { name: "Review" }));
    await expect(await screen.findByText(/A lending pool changed while you were checking/)).toBeVisible();
  },
};
export const WhenCashIsFree: Story = { play: async ({ userEvent }) => { await userEvent.click(await screen.findByRole("radio", { name: "When cash is free" })); } };
export const SharesCannotBeRead: Story = { args: { balances: null } };
export const PartAlreadyWaiting: Story = {
  args: { balances: made.balances({ me: { sharesAtoms: "400000000", lockedSharesAtoms: "160000000", claim: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" } } }) },
  play: async ({ userEvent }) => {
    await userEvent.click(await screen.findByRole("radio", { name: "All" }));
    await expect(screen.getByText("of what is free (60% of your share)")).toBeVisible();
  },
};
export const AllAlreadyWaiting: Story = {
  args: { balances: made.balances({ me: { sharesAtoms: "400000000", lockedSharesAtoms: "400000000", claim: { usdcAtoms: "1920000000", xlmAtoms: "4800000000" } } }) },
};
export const FiguresCannotBeRead: Story = {
  parameters: { world: made.world({ first: [refused(/\/exit-preview/, "READ_UNAVAILABLE", 503)] }) },
  play: async () => { await expect(await screen.findByText(/You can still take it out/)).toBeVisible(); },
};
export const Review: Story = { play: toReview };
export const PasskeyRefused: Story = { parameters: { world: { ...made.world(), passkey: "refused" } }, play: toSent };
export const PasskeyCancelled: Story = { parameters: { world: { ...made.world(), passkey: "cancelled" } }, play: toSent };
export const WaitingForThePasskey: Story = { parameters: { world: { ...made.world(), passkey: "waits" } }, play: toSent };
export const Confirming: Story = { play: toSent };
export const Confirmed: Story = { parameters: { world: made.world({ first: made.outcome("CONFIRMED") }) }, play: toSent };
export const Failed: Story = { parameters: { world: made.world({ first: made.outcome("FAILED") }) }, play: toSent };
export const AnswerLost: Story = {
  parameters: { world: made.world({ first: [lost(/\/signature$/)] }) },
  play: async (context) => {
    await toSent(context);
    await expect(await screen.findByRole("heading", { name: "We don't know yet" })).toBeVisible();
  },
};
export const ServerRefuses: Story = {
  parameters: { world: made.world({ first: [[/\/signature$/, () => new Response(JSON.stringify({ error: { code: "REQUEST_INVALID", field: "InsufficientLiquidity", requestId: "example" } }), { status: 400 })]] }) },
  play: toSent,
};
export const RequestDoesNotMatch: Story = {
  parameters: { world: made.world({ first: [ok(/\/exits$/, { ...made.signed.exit, consent: { ...made.signed.exit.consent, sharesAtoms: "1" } })] }) },
  play: async ({ userEvent }) => {
    await screen.findByText("You get about");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await expect(await screen.findByText("Signing is blocked.")).toBeVisible();
  },
};
export const Offline: Story = {
  parameters: { world: { ...made.world(), offline: true } },
  play: async ({ userEvent }) => {
    await screen.findByText("You get about");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    await expect(await screen.findByText(/You are offline/)).toBeVisible();
  },
};
