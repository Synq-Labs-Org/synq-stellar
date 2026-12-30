import type { Meta, StoryObj } from "@storybook/react-vite";
import { useEffect, useState } from "react";
import { expect, fn, screen, waitFor } from "storybook/test";
import { ok, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import * as made from "../group/money-tab/story-data/world.tsx";
import { AddMoney } from "./AddMoney.tsx";
import { amountFilled, coinFilled, deposit, gone, REF } from "../../../test/draft-fixtures.ts";

const meta = {
  title: "Groups/Money/Add money",
  component: AddMoney,
  args: { where: made.where(), balances: made.balances(), terms: made.terms(), now: made.signed.now, onClose: fn() },
  parameters: { ...view(made.world(), 900), docs: { description: { component: "Adding money, in a side sheet. Typing one coin fills in the other in the group's proportion." } } },
  beforeEach: () => made.pinned(),
} satisfies Meta<typeof AddMoney>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

const amounts: Play = async ({ userEvent }) => {
  await userEvent.type(await screen.findByLabelText("USDC, at most"), "40");
  const next = await screen.findByRole("button", { name: "Continue" });
  await waitFor(() => expect(next).toBeEnabled());
};
const toShare: Play = async (context) => {
  await amounts(context);
  await context.userEvent.click(screen.getByRole("button", { name: "Continue" }));
};
const toReview: Play = async (context) => {
  await toShare(context);
  await context.userEvent.click(screen.getByRole("checkbox", { name: /I own a share/ }));
  await context.userEvent.click(screen.getByRole("button", { name: "Review" }));
  const approve = await screen.findByRole("button", { name: "Approve with passkey" });
  await waitFor(() => expect(approve).toBeEnabled());
};
const toSent: Play = async (context) => {
  await toReview(context);
  await context.userEvent.click(screen.getByRole("button", { name: "Approve with passkey" }));
};

export const HowMuch: Story = { play: amounts };
export const OnlyOneCoin: Story = {
  args: { balances: made.empty() },
  play: async ({ userEvent }) => { await userEvent.type(await screen.findByLabelText("USDC, at most"), "40"); await expect(screen.getByText("This group takes both coins together")).toBeVisible(); },
};
export const NotAnAmount: Story = { play: async ({ userEvent }) => { await userEvent.type(await screen.findByLabelText("USDC, at most"), "1.00000001"); } };
export const WhatYouGet: Story = { play: toShare };
export const Review: Story = { play: async (context) => {
  await toReview(context);
  await expect(screen.getByText("Shares, about").parentElement).not.toHaveTextContent("Not known");
} };
export const Confirming: Story = { play: toSent };
export const Confirmed: Story = { parameters: { world: made.world({ first: made.outcome("CONFIRMED") }) }, play: toSent };
export const PasskeyRefused: Story = { parameters: { world: { ...made.world(), passkey: "refused" } }, play: toSent };
export const NoPriceNeeded: Story = {
  args: { where: made.where({ mode: "XLM_ONLY", baseAsset: "XLM" }) },
};
export const OneCoinAtAPriceIsOn: Story = {
  args: { where: made.where({ pricedDepositDeployed: true }), terms: made.terms({ price: { pricedDeposit: true } as never }) },
};
/** The group holds USDC and no XLM, so USDC alone needs no price. */
const noXlm = () => {
  const b = made.balances();
  return made.balances({ assets: b.assets.map((a) => (a.asset === "XLM" ? { ...a, heldAtoms: "0", cashAtoms: "0" } : a)) });
};
const oneCoin = [
  ok(/\/deposit-preview/, { sharesAtoms: made.signed.quote.sharesAtoms, takes: { usdcAtoms: "400000000", xlmAtoms: "0" }, priced: false, band: null, valueAtoms: null, heldAtoms: null }),
  ok(/\/deposits$/, made.signed.depositOne),
];
const chooseUsdc: Play = async ({ userEvent }) => {
  await userEvent.click(await screen.findByRole("radio", { name: "USDC only" }));
  await expect(screen.queryByRole("radio", { name: "XLM only" })).toBeNull();
};
const oneToReview: Play = async (context) => {
  await chooseUsdc(context);
  await context.userEvent.type(screen.getByLabelText("Amount in USDC"), "40");
  const next = screen.getByRole("button", { name: "Continue" });
  await waitFor(() => expect(next).toBeEnabled());
  await context.userEvent.click(next);
  await context.userEvent.click(screen.getByRole("checkbox", { name: /I own a share/ }));
  await context.userEvent.click(screen.getByRole("button", { name: "Review" }));
  const approve = await screen.findByRole("button", { name: "Approve with passkey" });
  await waitFor(() => expect(approve).toBeEnabled());
};
export const OneCoinWithoutAPrice: Story = { args: { balances: noXlm() }, parameters: { world: made.world({ first: oneCoin }) }, play: chooseUsdc };
export const ReviewOneCoinWithoutAPrice: Story = { args: { balances: noXlm() }, parameters: { world: made.world({ first: oneCoin }) }, play: oneToReview };
export const TheOtherCoinArrivedBeforeSigning: Story = {
  args: { balances: noXlm() },
  parameters: { world: made.world({ first: [...oneCoin, ok(/\/balances$/, made.balances())] }) },
  play: async (context) => {
    await oneToReview(context);
    await context.userEvent.click(screen.getByRole("button", { name: "Approve with passkey" }));
    await expect(await screen.findByText(/The group holds XLM now.*Nothing was signed/)).toBeVisible();
  },
};
export const TheOtherCoinArrived: Story = {
  args: { balances: noXlm() },
  render: (args) => {
    const [balances, setBalances] = useState(args.balances);
    useEffect(() => {
      const arrive = () => setBalances(made.balances());
      window.addEventListener("story:arrive", arrive);
      return () => window.removeEventListener("story:arrive", arrive);
    }, []);
    return <AddMoney {...args} balances={balances} />;
  },
  play: async (context) => {
    await chooseUsdc(context);
    window.dispatchEvent(new Event("story:arrive"));
    await expect(await screen.findByText("The group holds XLM now, so USDC cannot be added on its own.")).toBeVisible();
  },
};
export const PriceMovedBeforeSigning: Story = {
  parameters: { world: made.world({ first: [
    ok(/\/deposit-preview/, { ...made.signed.quote, takes: { ...made.signed.quote.takes, xlmAtoms: "900000000" } }),
    ok(/\/deposits$/, { ...made.signed.deposit, consent: { ...made.signed.deposit.consent, sharesAtoms: "83000000" } }),
  ] }) },
  play: async (context) => {
    await toShare(context);
    await context.userEvent.click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await context.userEvent.click(screen.getByRole("button", { name: "Review" }));
    await expect(await screen.findByText("The price moved: 99.9999996 XLM, not 90 XLM.")).toBeVisible();
    await expect(screen.queryByRole("button", { name: "Approve with passkey" })).toBeNull();
  },
};
export const PreviewRefused: Story = {
  parameters: { world: made.world({ first: [refused(/\/deposit-preview/, "READ_UNAVAILABLE", 503)] }) },
  play: async ({ userEvent }) => { await userEvent.type(await screen.findByLabelText("USDC, at most"), "40"); },
};
const lent = [refused(/\/deposit-preview/, "REQUEST_INVALID", 400, "BOTH_WHILE_LENT")];
const typeWhileLent: Play = async ({ userEvent }) => {
  await userEvent.type(await screen.findByLabelText("USDC, at most"), "40");
  await expect(await screen.findByText(/both coins can't be added together just now/)).toBeVisible();
  await expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
};
export const BothCoinsWhileLent: Story = { parameters: { world: made.world({ first: lent }) }, play: typeWhileLent };
export const BothCoinsWhileLentOneAtAPriceAllowed: Story = {
  args: { where: made.where({ pricedDepositDeployed: true }), terms: made.terms({ price: { pricedDeposit: true } as never }) },
  parameters: { world: made.world({ first: lent }) },
  play: async (context) => {
    await typeWhileLent(context);
    await expect(screen.getByText(/add one coin at a price instead/)).toBeVisible();
  },
};
export const TypedBeforeTheFiguresWereRead: Story = {
  args: { balances: null },
  render: (args) => {
    const [balances, setBalances] = useState(args.balances);
    useEffect(() => {
      const arrive = () => setBalances(made.balances());
      window.addEventListener("story:arrive", arrive);
      return () => window.removeEventListener("story:arrive", arrive);
    }, []);
    return <AddMoney {...args} balances={balances} />;
  },
  play: async ({ userEvent }) => {
    await userEvent.type(await screen.findByLabelText("USDC, at most"), "40");
    window.dispatchEvent(new Event("story:arrive"));
    await waitFor(() => expect(screen.getByLabelText("XLM, at most")).not.toHaveValue(""));
  },
};
export const Paused: Story = { args: { terms: made.terms({ paused: true }) } };
export const DepositsOff: Story = { args: { where: made.where({ newDepositsEnabled: false }) } };
export const RulesEnded: Story = { args: { terms: made.terms({ expiresAt: new Date(made.signed.now - 1000).toISOString() }) } };
export const LeftOutOfTheRules: Story = { args: { terms: made.terms({ members: [] }) } };
export const RulesNotSigned: Story = { args: { terms: { vault: null, active: null, proposal: null } as never } };

const named = (sharesAtoms: string): Story => ({
  parameters: { world: made.world({ first: [ok(/\/deposits$/, { ...made.signed.deposit, consent: { ...made.signed.deposit.consent, sharesAtoms } })] }) },
  play: async (context) => {
    await toShare(context);
    await context.userEvent.click(screen.getByRole("checkbox", { name: /I own a share/ }));
    await context.userEvent.click(screen.getByRole("button", { name: "Review" }));
    await expect(await screen.findByRole("button", { name: "Approve with passkey" })).toBeVisible();
    await expect(screen.getByText("Shares, about").parentElement).toHaveTextContent("Not known");
  },
});
export const FewerSharesThanSignedFor: Story = named("1");
export const MoreSharesThanTheAmountsCanBuy: Story = named("9000000000000");

/* Opened from a card: only the coin and amount the person wrote are filled. */
const DRAFT = /\/assistant\/drafts\//;
const GROUP_ID = made.where().groupId;
const fromCard = (draft: unknown) => ({ world: { ...made.world({ first: [ok(DRAFT, draft)] }), hash: `#/g/${GROUP_ID}/funding?draft=${REF}` } });

export const FilledFromACard: Story = { parameters: fromCard(deposit(GROUP_ID)) };
export const CardNamesACoinTheGroupDoesNotHold: Story = {
  args: { where: made.where({ mode: "XLM_ONLY", baseAsset: "XLM" }) },
  parameters: fromCard(deposit(GROUP_ID, { coin: coinFilled("USDC"), amount: amountFilled("500000000", "50") })),
};
export const CardWithoutAnAmount: Story = { parameters: fromCard(deposit(GROUP_ID, { amount: { filled: false, why: "NOT_NAMED", sentence: "No amount is written." } })) };
export const CardHasEnded: Story = { parameters: fromCard(gone("DEPOSIT", GROUP_ID, "This has run out. Ask again.", "ENDED")) };
