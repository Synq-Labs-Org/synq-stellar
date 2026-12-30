import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, waitFor } from "storybook/test";
import type { AssetBalances, AssetHolders, AssetTermsView } from "@sync-stellar/schemas";
import { json, LONG_NAME, ok, RAVI, refused } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import type { Reply } from "../../../.storybook/world.ts";
import { NODE_URL } from "../../lib/chain-read.ts";
import { TOKENS } from "../../lib/pins.ts";
import { MoneyAsset } from "../group/MoneyTab.tsx";
import * as made from "../group/money-tab/story-data/world.tsx";

/* A euro vault of 420, as drawn: the reader's 140, Ada's 180, Mei's 100. Amounts and people are made up. */
const UNIT = 10_000_000n;
const atoms = (euro: number) => String(BigInt(euro) * UNIT);
const MEI = "99999999-9999-4999-8999-999999999999";
const MEI_ACCOUNT = made.signed.contracts[2]!.address;
const people = [
  { userId: made.ADA, displayName: "Kim Example", smartAccount: made.signed.member },
  { userId: RAVI, displayName: "Ada", smartAccount: made.signed.holder },
  { userId: MEI, displayName: "Mei", smartAccount: MEI_ACCOUNT },
];
const group = made.group({ mode: "EURC_ONLY", baseAsset: "EURC", assets: [{ asset: "EURC", contract: TOKENS.EURC }] });

const balances = (held = 420, mine = 140, over: Partial<AssetBalances> = {}): AssetBalances => ({
  groupId: made.signed.group, ledger: 1234, mode: "EURC_ONLY", baseAsset: "EURC", totalShares: atoms(held), lockedShares: "0",
  assets: [{ asset: "EURC", heldAtoms: atoms(held), cashAtoms: atoms(held), reservedExitAtoms: "0", inPoolsAtoms: "0" }], positions: [], frozen: false,
  me: { sharesAtoms: atoms(mine), lockedSharesAtoms: "0", claim: { usdcAtoms: atoms(mine), xlmAtoms: "0" } },
  value: { status: "OK", asset: "EURC", lowAtoms: atoms(held), highAtoms: atoms(held), prices: [] },
  ...over,
});
const holder = (address: string, userId: string, euro: number) => ({ address, userId, sharesAtoms: atoms(euro), member: true, approved: true, payableAt: null });
const holders: AssetHolders = { holders: [holder(made.signed.member, made.ADA, 140), holder(made.signed.holder, RAVI, 180), holder(MEI_ACCOUNT, MEI, 100)] };
const none = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const rules = (paused = false): AssetTermsView => made.terms({
  mode: "EURC_ONLY", hash: made.signed.euroRules.hash, paramsXdr: made.signed.euroRules.paramsXdr,
  limits: { USDC: none, XLM: none, EURC: none }, price: null, paused,
});

const own = (euro: number | null) => ok(/\/v1\/me\/balances$/, {
  networkId: "0".repeat(64), wallets: [],
  account: { address: made.signed.member, deployed: true, balances: euro === null ? null : [{ asset: "EURC", atoms: atoms(euro) }] },
});

interface Over { held?: AssetBalances; have?: number | null; first?: Reply[]; terms?: AssetTermsView; hash?: string }
const world = ({ held = balances(), have = 95, first = [], terms = rules(), hash = "vault" }: Over = {}) => ({
  ...view({
    ...made.world({ balances: held, terms, first: [
      ...first,
      [new RegExp(NODE_URL.replace(/[.]/g, "\\.")), () => json(made.signed.euroNodeEntries)] as Reply,
      ok(/\/asset-vault\/holders$/, holders),
      own(have),
      ok(/\/deposit-preview/, { sharesAtoms: atoms(60), takes: { usdcAtoms: atoms(60), xlmAtoms: "0" }, priced: false, band: null, valueAtoms: null, heldAtoms: null }),
      ok(/\/asset-vault\/deposits$/, made.signed.depositEuro),
    ] }),
    hash: `#/g/${made.signed.group}/${hash}`,
  }, 900),
});

const meta = {
  title: "Groups/Money/Euro vault",
  component: MoneyAsset,
  args: { groupId: made.signed.group, group, name: "Porto house", people, me: made.ADA, names: () => "Ada", onSetUp: () => {}, part: "money" },
  parameters: { ...world(), docs: { description: { component: "A euro vault's money: the total in euros, adding and taking out, and each person's part." } } },
  decorators: [made.framed],
  beforeEach: () => made.pinned(),
} satisfies Meta<typeof MoneyAsset>;

export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story["play"]>;

export const WithMoney: Story = {
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("€420")).toBeVisible();
    await expect(await canvas.findByText("€180")).toBeVisible();
    await expect(canvas.getByText("€140")).toBeVisible();
    await expect(canvas.getByText("Circle issues EURC. It can freeze it, but not take it back.")).toBeVisible();
    await expect(canvas.queryByText(/\$|USDC/)).toBeNull();
  },
};
export const Empty: Story = {
  parameters: world({ held: balances(0, 0), first: [ok(/\/asset-vault\/holders$/, { holders: [] })] }),
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getAllByText("€0").length).toBe(4)); },
};
export const NotRead: Story = {
  parameters: world({ first: [refused(/\/asset-vault\/balances$/)] }),
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getAllByText("Not known").length).toBeGreaterThan(0)); },
};
export const HoldersNotRead: Story = {
  parameters: world({ first: [refused(/\/asset-vault\/holders$/)] }),
  play: async ({ canvas }) => {
    await expect(await canvas.findByText("€420")).toBeVisible();
    await waitFor(() => expect(canvas.getAllByText("Not known").length).toBe(2));
  },
};
export const LongName: Story = { args: { people: [people[0]!, { ...people[1]!, displayName: LONG_NAME }, people[2]!] } };

const typed: Play = async ({ userEvent }) => {
  await userEvent.type(await screen.findByLabelText("Amount in EURC"), "60");
  const add = await screen.findByRole("button", { name: "Add €60" });
  await waitFor(() => expect(add).toBeEnabled());
};
const reviewed: Play = async (context) => {
  await typed(context);
  await context.userEvent.click(screen.getByRole("button", { name: "Add €60" }));
  const approve = await screen.findByRole("button", { name: "Approve with passkey" });
  await waitFor(() => expect(approve).toBeEnabled());
};
const sent: Play = async (context) => {
  await reviewed(context);
  await context.userEvent.click(screen.getByRole("button", { name: "Approve with passkey" }));
};
const add = { args: { part: "add" as const } };

export const AddMoney: Story = { ...add, parameters: world({ hash: "funding" }), play: async (context) => {
  await typed(context);
  await expect(screen.getByText("Vault after").parentElement).toHaveTextContent("€480");
  await expect(screen.getByText("You have").parentElement).toHaveTextContent("€95");
} };
export const MoreThanYouHave: Story = { ...add, parameters: world({ hash: "funding", have: 20 }), play: async ({ userEvent }) => {
  await userEvent.type(await screen.findByLabelText("Amount in EURC"), "60");
  await expect(await screen.findByText("You have less than that.")).toBeVisible();
  await expect(screen.getByRole("button", { name: "Add €60" })).toBeDisabled();
} };
export const NoEuros: Story = { ...add, parameters: world({ hash: "funding", have: 0 }), play: async () => {
  await expect(await screen.findByText("You have no EURC.")).toBeVisible();
} };
export const OwnEurosNotKnown: Story = { ...add, parameters: world({ hash: "funding", have: null }), play: async () => {
  await waitFor(() => expect(screen.getByText("You have").parentElement).toHaveTextContent("Not known"));
} };
export const Review: Story = { ...add, parameters: world({ hash: "funding" }), play: reviewed };
export const Confirming: Story = { ...add, parameters: world({ hash: "funding" }), play: sent };
export const Confirmed: Story = { ...add, parameters: world({ hash: "funding", first: made.outcome("CONFIRMED") }), play: async (context) => {
  await sent(context);
  await expect(await screen.findByRole("heading", { name: "Confirmed" })).toBeVisible();
} };
export const Failed: Story = { ...add, parameters: world({ hash: "funding", first: made.outcome("FAILED") }), play: async (context) => {
  await sent(context);
  await expect(await screen.findByText("It didn't go through. Your money didn't move.")).toBeVisible();
  await context.userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect(await screen.findByLabelText("Amount in EURC")).toHaveValue("60");
} };
export const Frozen: Story = { ...add, parameters: world({ hash: "funding", held: balances(420, 140, { frozen: true }) }), play: async () => {
  await expect(await screen.findByText("Circle has frozen this vault's EURC. It can't move for now.")).toBeVisible();
  await expect(screen.getByRole("button", { name: "Add money" })).toBeDisabled();
} };
export const FrozenTakeOut: Story = { parameters: world({ hash: "vault?leave", held: balances(420, 140, { frozen: true }) }), play: async () => {
  await expect(await screen.findByText("Circle has frozen this vault's EURC. It can't move for now.")).toBeVisible();
} };
export const Paused: Story = { ...add, parameters: world({ hash: "funding", terms: rules(true) }), play: async () => {
  await expect(await screen.findByText(/The group is paused/)).toBeVisible();
} };
