import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ago, contract, EVERYTHING, HASH, never, ok, refused, uuid } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { peopleLive } from "../../.storybook/people.ts";
import { asked, type World } from "../../.storybook/world.ts";
import { Wallets } from "./Wallets.tsx";

const MINE = /\/v1\/me\/wallets$/;
const A = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const B = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNVB";
const wallet = (c: string, address: string, status = "VERIFIED") => ({
  id: uuid(c), address, status, method: "SEP53_MESSAGE", capabilities: ["FUNDING_SOURCE"], verifiedAt: ago(900),
});
const world = (linked: object[]): World => ({ replies: [
  ok(MINE, { networkId: HASH, account: null, linked }),
  ok(/\/v1\/account$/, { smartAccount: null, passkeys: [], deployment: null }),
  ok(/\/v1\/me\/balances$/, { networkId: HASH, account: { address: contract("A"), deployed: true, balances: [{ asset: "XLM", atoms: "1000000000" }, { asset: "USDC", atoms: "2505000000" }] }, wallets: [] }),
  ok(/\/v1\/groups$/, { groups: [] }),
  ok(/\/spendable$/, { address: A, xlmAtoms: "950000000", usdcAtoms: "120000000", reserveStroops: "15000000", classicFeeStroops: "100000" }),
  ok(/\/v1\/me\/wallets\/[^/]+$/, { ok: true }),
] });
const one = [wallet("1", A)];

const meta = {
  title: "Wallet and payments/Wallets",
  component: Wallets,
  args: { people: peopleLive() },
  argTypes: { people: { control: false } },
  parameters: { ...view(world([]), 900), docs: { description: { component: "A wallet the member already has: connect it by proving its key, remove it, or pay from it. A linked wallet only pays; it never signs the member in and recovers nothing." } } },
} satisfies Meta<typeof Wallets>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OffersToConnectFreighter: Story = {
  name: "Offers to connect Freighter",
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Connect Freighter" })).toBeEnabled(); },
};
export const Offline: Story = {
  parameters: { world: { ...world([]), offline: true } },
  play: async ({ canvas }) => { await expect(await canvas.findByRole("button", { name: "Connect Freighter" })).toBeDisabled(); },
};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const OneConnected: Story = { parameters: { world: world(one) } };
export const TwoAndOneNotUsable: Story = { parameters: { world: world([...one, wallet("2", B, "NOT_VERIFIED")]) } };
export const Removing: Story = {
  parameters: { world: world(one) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /^Remove wallet/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(asked.some((a) => a.method === "DELETE")).toBe(true));
  },
};
export const PayingFromIt: Story = {
  parameters: { world: world(one) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Pay from it" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Review" }));
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
    await expect(asked.some((a) => a.method === "POST")).toBe(false);
  },
};
export const PayingUnavailable: Story = {
  parameters: { world: { replies: [refused(/\/v1\/me\/balances$/), ...world(one).replies!] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Pay from it" }));
    await waitFor(async () => expect(await canvas.findByText("Paying is unavailable.")).toBeVisible());
  },
};
