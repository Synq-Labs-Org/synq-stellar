import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import type { AssetGroupDto, AssetTermsView, MyArrivals } from "@sync-stellar/schemas";
import data from "../../../.storybook/fixtures/from-chain.json" with { type: "json" };
import { never, ok, refused } from "../../../.storybook/example.ts";
import type { World } from "../../../.storybook/world.ts";
import { walletDouble, type Double } from "../../../test/wallet-double.ts";
import type { Kept } from "../../lib/fromChain.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import { GroupChainChoice, GroupChainSheet } from "./GroupChainSheet.tsx";
import { GroupFromChain } from "./GroupFromChain.tsx";

const { account, groupBurn: burn, now } = data as unknown as { account: string; now: number; groupBurn: NonNullable<Kept["calls"]> };
const ID = burn.id;
const RECEIVER = "CBELTNVMHMO5PDETHVPWW6RDULYRLVLNS54Y4OCOMN4TFYUECASDBTVH";
const HASH = `0x${"3".repeat(64)}`;
const SOURCES: MyArrivals["sources"] = [
  { sourceDomain: 6, chainId: 84532, sourceName: "Base Sepolia", sourceToken: "0x036cbd53842c5426634e7929541ec2318f3dcf7e", minutes: 16 },
  { sourceDomain: 26, chainId: 5042002, sourceName: "Arc Testnet", sourceToken: "0x3600000000000000000000000000000000000000", minutes: 1 },
];
const group = { status: "READY", newDepositsEnabled: true, mode: "USDC_ONLY", contracts: [], assets: [] } as unknown as AssetGroupDto;
const rules = { hash: "33".repeat(32), paused: false, expiresAt: new Date(now + 30 * 86_400_000).toISOString(), members: [{ address: account }] } as unknown as NonNullable<AssetTermsView["active"]>;

const arrival = (state: MyArrivals["arrivals"][number]["state"], over: Partial<MyArrivals["arrivals"][number]> = {}): MyArrivals["arrivals"][number] => ({
  id: ID, kind: "GROUP", sourceDomain: 6, state, claimId: "ab".repeat(32), amountAtoms: "250000000", minReceivedAtoms: "250000000", recipient: RECEIVER,
  payee: account, recovery: account, expiresAt: Math.floor(now / 1000) + 80_000, sources: [{ txHash: HASH, state: "SENT", reason: null, destinationTxHash: null }],
  creditTxHash: null, creditedAtoms: null, recoveries: [], note: null, outlook: null, createdAt: new Date(now - 60_000).toISOString(), ...over,
});
const kept = (over: Partial<Kept> = {}): Record<string, string> => ({
  [`sync.from-chain.${account}`]: JSON.stringify({
    v: 1, id: ID, atoms: "250000000", domain: 6, phase: "calls", at: now - 60_000, quote: { id: ID }, calls: burn, from: null, approveHash: null, approved: false, burnHash: null,
    group: { groupId: "g", name: "Lisbon trip", receiver: RECEIVER, claimId: "ab".repeat(32), expiresAt: Math.floor(now / 1000) + 80_000 }, ...over,
  }),
});
const sent = kept({ phase: "sent", burnHash: HASH, approved: true, from: "0x1111111111111111111111111111111111111111" });

function world(over: { arrivals?: MyArrivals["arrivals"]; sources?: MyArrivals["sources"]; local?: Record<string, string> } & Omit<World, "local"> = {}): World {
  const { arrivals = [], sources = SOURCES, replies = [], ...rest } = over;
  return { now, ...rest, replies: [...replies, ok(/\/v1\/bridge-arrivals$/, { sources, arrivals }), ok(/preview/, { sharesAtoms: "250000000", takes: { usdcAtoms: "250000000", xlmAtoms: "0" }, priced: false, band: null, valueAtoms: null, heldAtoms: null }), ok(/\/source$/, { ok: true })] };
}

const meta = {
  title: "Groups/Adding from another chain",
  component: GroupFromChain,
  subcomponents: { GroupChainChoice, GroupChainSheet },
  args: { groupId: "g", name: "Lisbon trip", group, member: account, rules, now, onClose: () => {} },
  render: (args) => <Sheet title="Add from another chain" onClose={() => {}} onBack={() => {}}><GroupFromChain {...args} /></Sheet>,
  parameters: { world: world(), docs: { story: { inline: false, iframeHeight: 720 } } },
  // The wallet is a test double: it signs and sends nothing.
  beforeEach: ({ parameters }) => walletDouble((parameters.wallet ?? { chainId: 84532 }) as Partial<Double>).install(),
} satisfies Meta<typeof GroupFromChain>;

export default meta;
type Story = StoryObj<typeof meta>;

const panel = () => within(document.body);
const see = (text: string | RegExp) => waitFor(() => expect(document.body.textContent).toMatch(text), { timeout: 4000 });
const press = async (name: string | RegExp) => userEvent.click(await panel().findByRole("button", { name }, { timeout: 4000 }));
/** Once the number of shares is read: until then the button is not for pressing. */
const add = async () => {
  const button = await panel().findByRole("button", { name: /with passkey/ }, { timeout: 4000 });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
  await userEvent.click(button);
};
const review = async () => {
  await press("Continue");
  await userEvent.type(await panel().findByLabelText("USDC"), "25");
  await press("Continue");
  await see("If it can't join");
};

export const WhichChain: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(/bridge-arrivals$/)] } } };
export const NotOffered: Story = { parameters: { world: world({ sources: [] }) } };
export const Paused: Story = { args: { rules: { ...rules, paused: true } } };
export const NoRules: Story = { args: { rules: null } };
export const Offline: Story = { parameters: { world: world({ offline: true }) } };
export const Review: Story = { play: review };
export const WaitingForPasskey: Story = {
  parameters: { world: world({ replies: [never(/chain-deposits$/)] }) },
  play: async () => { await review(); await add(); await see("Waiting for your passkey"); },
};
export const Refused: Story = {
  parameters: { world: world({ replies: [refused(/chain-deposits$/, "MANDATE_NOT_OPEN", 409)] }) },
  play: async () => { await review(); await add(); await see("MANDATE_NOT_OPEN"); },
};
export const OldDataAsleep: Story = {
  parameters: { world: world({ replies: [refused(/chain-deposits$/, "RESTORE_NEEDED", 409)] }) },
  play: async () => { await review(); await add(); await see("Old data had to be woken first"); },
};
export const Send: Story = { parameters: { world: world({ local: kept() }) } };
export const WaitingInWallet: Story = {
  parameters: { world: world({ local: kept({ approved: true, from: "0x1111111111111111111111111111111111111111" }) }), wallet: { chainId: 84532, allowance: 25_000_000n, burn: "silent" } },
  play: async () => { await press(/Connect/); await press("Send 25 USDC"); await see("Confirm in your wallet"); },
};
export const WalletRefused: Story = {
  parameters: { world: world({ local: kept({ approved: true, from: "0x1111111111111111111111111111111111111111" }) }), wallet: { chainId: 84532, allowance: 25_000_000n, burn: "refuses" } },
  play: async () => { await press(/Connect/); await press("Send 25 USDC"); },
};
export const OnItsWay: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("AWAITING_ATTESTATION")] }) } };
export const Added: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("CREDITED", { creditedAtoms: "250000000", creditTxHash: "9".repeat(64) })] }) } };
export const ComingBack: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("RECOVERY_NEEDED")] }) } };
export const CouldNotJoin: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("RECOVERED", { recoveries: [{ txHash: "4".repeat(64), atoms: "250000000" }] })] }) } };
export const Offered: Story = { render: (args) => <GroupChainChoice groupId={args.groupId} member={args.member} /> };
export const InItsSheet: Story = { render: (args) => <GroupChainSheet {...args} /> };
export const Phone: Story = { ...Review, globals: { viewport: { value: "phone", isRotated: false } } };
