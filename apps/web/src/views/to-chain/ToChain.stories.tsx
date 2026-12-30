import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import type { Departure, DepartureList } from "@sync-stellar/schemas";
import { never, ok, refused } from "../../../.storybook/example.ts";
import type { World } from "../../../.storybook/world.ts";
import data from "../../../.storybook/fixtures/from-chain.json" with { type: "json" };
import { Sheet } from "../../ui/Sheet.tsx";
import { ChainMark } from "../from-chain/parts.tsx";
import { ToChain, ToChainRows } from "./ToChain.tsx";
import { useToChain } from "./useToChain.ts";

const { account, now } = data as unknown as { account: string; now: number };
const ID = "ab".repeat(32);
const TO = "0x52908400098527886E0F7030069857D2E4169EE7";
const CHAINS: DepartureList["chains"] = [
  { domain: 6, chainId: 84532, name: "Base Sepolia", expectedSeconds: 7 }, { domain: 0, chainId: 11155111, name: "Ethereum Sepolia", expectedSeconds: 10 },
  { domain: 3, chainId: 421614, name: "Arbitrum Sepolia", expectedSeconds: 8 }, { domain: 2, chainId: 11155420, name: "OP Sepolia", expectedSeconds: 10 },
  { domain: 26, chainId: 5042002, name: "Arc Testnet", expectedSeconds: 7 },
];
const departure = (state: Departure["state"], over: Partial<Departure> = {}): Departure => ({
  id: ID, state, domain: 6, chainId: 84532, chainName: "Base Sepolia", recipient: TO, amountAtoms: "400000000", feeAtoms: "568000", arrivesAtoms: "399432000",
  feeFinal: false, expectedSeconds: 7, createdAt: new Date(now - 30_000).toISOString(), burnTxHash: null, mintTxHash: null, reason: null, manual: null, ...over,
});
function world(departures: Departure[] = [], over: World = {}): World {
  const { replies = [], ...rest } = over;
  return { now, ...rest, replies: [...replies, ok(/\/v1\/departures$/, { chains: CHAINS, departures }), ok(/\/v1\/departures\/[0-9a-f]+$/, departures[0])] };
}

function Panel({ openId }: { openId: string | null }) {
  const state = useToChain(true);
  return (
    <Sheet title="To another chain" onClose={() => {}}>
      <ToChain account={account} state={state} openId={openId} onOpen={() => {}} onClose={() => {}} />
    </Sheet>
  );
}
function Rows() {
  return <ToChainRows state={useToChain(true)} onOpen={() => {}} />;
}

const meta = {
  title: "Wallet and payments/To another chain",
  component: ToChain,
  subcomponents: { ToChainRows, ChainMark },
  args: { account, openId: null, state: { chains: CHAINS, departures: [], loading: false, failed: null, shown: true, reload: () => {} }, onOpen: () => {}, onClose: () => {} },
  render: (args) => <Panel openId={args.openId} />,
  parameters: { world: world(), docs: { story: { inline: false, iframeHeight: 720 } } },
} satisfies Meta<typeof ToChain>;

export default meta;
type Story = StoryObj<typeof meta>;

const panel = () => within(document.body);
const see = (text: string | RegExp) => waitFor(() => expect(document.body.textContent).toMatch(text), { timeout: 4000 });
const press = async (name: string | RegExp) => userEvent.click(await panel().findByRole("button", { name }, { timeout: 4000 }));
const typeAddress = async (to: string) => userEvent.type(await panel().findByLabelText("To this address"), to);
const open = { openId: ID };

export const Form: Story = { play: async () => { await typeAddress(TO); await userEvent.type(await panel().findByLabelText("USDC"), "40"); } };
export const Empty: Story = {};
export const WhichChain: Story = { play: async () => { await press(/Change/); await see("To which chain?"); } };
export const MistypedAddress: Story = { play: async () => { await typeAddress(TO.toLowerCase()); await see("capitals were lost"); } };
export const Reading: Story = { parameters: { world: { replies: [never(/departures$/)] } } };
export const NotOffered: Story = { parameters: { world: { now, replies: [ok(/departures$/, { chains: [], departures: [] })] } } };
export const Offline: Story = { parameters: { world: world([], { offline: true }) } };
export const NotEnough: Story = {
  parameters: { world: world([], { replies: [refused(/\/v1\/departures$/, "NOT_ENOUGH_FUNDS", 409)] }) },
};
export const Review: Story = { args: open, parameters: { world: world([departure("APPROVE")]) } };
export const SecondApproval: Story = { args: open, parameters: { world: world([departure("BURN")]) } };
export const WaitingForPasskey: Story = {
  args: open, parameters: { world: world([departure("APPROVE")], { replies: [never(/prepare$/)] }) },
  play: async () => { await press(/with passkey/); await see("Waiting for your passkey"); },
};
export const PasskeyStepRefused: Story = {
  args: open, parameters: { world: world([departure("BURN")], { replies: [refused(/prepare$/, "PAYMENT_CHANGED", 409)] }) },
  play: async () => { await press(/with passkey/); await see("fee on the other side went up"); },
};
export const OldDataAsleep: Story = {
  args: open, parameters: { world: world([departure("BURN")], { replies: [refused(/prepare$/, "RESTORE_NEEDED", 409)] }) },
  play: async () => { await press(/with passkey/); await see("Old data had to be woken first"); },
};
export const DidNotLeave: Story = { args: open, parameters: { world: world([departure("BURN", { reason: "FAILED" })]) } };
export const Allowing: Story = { args: open, parameters: { world: world([departure("APPROVING")]) } };
export const Sending: Story = { args: open, parameters: { world: world([departure("BURNING")]) } };
export const OnItsWay: Story = { args: open, parameters: { world: world([departure("BURNED")]) } };
export const Late: Story = { args: open, parameters: { world: world([departure("BURNED", { createdAt: new Date(now - 3_600_000).toISOString() })]) } };
export const FinishItYourself: Story = {
  args: open,
  parameters: { world: world([departure("ATTESTED", { createdAt: new Date(now - 3_600_000).toISOString(), manual: { chainId: 84532, to: "0xe737e5cebeeba77efe34d4aa090756590b1ce275", data: `0x57ecfd28${"0".repeat(320)}` } })]) },
};
export const NotForwarded: Story = {
  args: open,
  parameters: { world: world([departure("ATTESTED", { reason: "NOT_FORWARDED", manual: { chainId: 84532, to: "0xe737e5cebeeba77efe34d4aa090756590b1ce275", data: `0x57ecfd28${"0".repeat(320)}` } })]) },
  play: async () => { await see("Circle did not send it on"); },
};
export const Arrived: Story = { args: open, parameters: { world: world([departure("ARRIVED", { mintTxHash: `0x${"9".repeat(64)}` })]) } };
export const Waiting: Story = { render: () => <Rows />, parameters: { world: world([departure("BURNED")]) } };
export const Phone: Story = { ...Review, globals: { viewport: { value: "phone", isRotated: false } } };
