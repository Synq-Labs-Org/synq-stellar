import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import type { ArrivalStatus, MyArrivals } from "@sync-stellar/schemas";
import data from "../../../.storybook/fixtures/from-chain.json" with { type: "json" };
import { lost, never, ok } from "../../../.storybook/example.ts";
import type { World } from "../../../.storybook/world.ts";
import { OTHER_ADDRESS, walletDouble, type Double } from "../../../test/wallet-double.ts";
import { forgetWalletRequests, type Kept } from "../../lib/fromChain.ts";
import { Sheet } from "../../ui/Sheet.tsx";
import { FromChain } from "./FromChain.tsx";
import { useFromChain } from "./useFromChain.ts";

const { account, quote, burn, now } = data as unknown as { account: string; now: number; quote: Kept["quote"]; burn: NonNullable<Kept["calls"]> };
const ID = quote.id!;
const HASH = `0x${"3".repeat(64)}`;
const SOURCES: MyArrivals["sources"] = [{ sourceDomain: 26, chainId: 5042002, sourceName: "Arc testnet", sourceToken: "0x3600000000000000000000000000000000000000", minutes: 1 }];

const arrival = (state: ArrivalStatus["state"], over: Partial<MyArrivals["arrivals"][number]> = {}): MyArrivals["arrivals"][number] => ({
  id: ID, kind: "PERSONAL", state, claimId: quote.claimId!, amountAtoms: "250000000", minReceivedAtoms: "250000000", recipient: quote.summary!.recipientAddress,
  payee: account, recovery: account, expiresAt: quote.expiresAt, sources: [{ txHash: HASH, state: "SENT", reason: null, destinationTxHash: null }],
  creditTxHash: null, creditedAtoms: null, recoveries: [], note: null, outlook: null, createdAt: new Date(now - 60_000).toISOString(), ...over,
});

const kept = (over: Partial<Kept> = {}): Record<string, string> => ({
  [`sync.from-chain.${account}`]: JSON.stringify({
    v: 1, id: ID, atoms: "250000000", phase: "calls", at: now - 60_000, quote, calls: burn, from: null, approveHash: null, approved: false, burnHash: null, ...over,
  } satisfies Kept),
});
const approved = { approved: true, from: "0x1111111111111111111111111111111111111111" };

function world(over: { arrivals?: MyArrivals["arrivals"]; sources?: MyArrivals["sources"]; local?: Record<string, string> } & Omit<World, "local"> = {}): World {
  const { arrivals = [], sources = SOURCES, replies = [], ...rest } = over;
  return {
    now, ...rest,
    replies: [
      ...replies,
      ok(/\/v1\/bridge-arrivals$/, { sources, arrivals }),
      ok(/\/v1\/bridge-arrivals\/quote$/, quote),
      ok(/\/burn$/, burn),
      ok(/\/source$/, { ok: true }),
    ],
  };
}

function Panel({ confirmed = true }: { confirmed?: boolean }) {
  const state = useFromChain(account);
  return (
    <Sheet title="From another chain" onClose={() => {}} onBack={() => {}}>
      <FromChain account={account} confirmed={confirmed} state={state} />
    </Sheet>
  );
}

const meta = {
  title: "Wallet and payments/From another chain",
  component: FromChain,
  args: { account, confirmed: true, state: { sources: SOURCES, current: { kind: "none" }, arrivals: [], loading: false, failed: null, shown: true, reload: () => {} } },
  render: (args) => <Panel confirmed={args.confirmed} />,
  parameters: {
    world: world(),
    docs: { story: { inline: false, iframeHeight: 720 }, description: { component: "Adding USDC from another chain, one step at a time, in the money panel. The wallet here is a test double." } },
  },
  // The wallet is a test double: it signs and sends nothing.
  beforeEach: ({ parameters }) => {
    forgetWalletRequests();
    return parameters.wallet === null ? undefined : walletDouble(parameters.wallet as Partial<Double>).install();
  },
} satisfies Meta<typeof FromChain>;

export default meta;
type Story = StoryObj<typeof meta>;

const panel = () => within(document.body);
const see = (text: string | RegExp) => waitFor(() => expect(document.body.textContent).toMatch(text), { timeout: 4000 });
const press = async (name: string | RegExp) => userEvent.click(await panel().findByRole("button", { name }, { timeout: 4000 }));
const howMuch = async () => {
  await userEvent.type(await panel().findByLabelText("USDC"), "25");
  await press("Continue");
};
const connected = async () => { await howMuch(); await press(/Connect Test double wallet/); };

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(/bridge-arrivals$/)] } } };
export const NotOffered: Story = { parameters: { world: world({ sources: [] }) } };
export const AddressNotConfirmed: Story = { args: { confirmed: false } };
export const OtherChainNotChecked: Story = { parameters: { world: world({ sources: [{ ...SOURCES[0]!, chainId: 8453, sourceDomain: 6 }] }) } };
export const BadAmount: Story = { play: async () => { await userEvent.type(await panel().findByLabelText("USDC"), "0.0000001"); await see("at most 6 decimals"); } };
export const Offline: Story = { parameters: { world: world({ offline: true }) } };
export const ServerRefuses: Story = {
  parameters: { world: world({ replies: [ok(/quote$/, { id: null, canBurn: false, reason: "CCTP_ROUTE_DISABLED", pair: null, claimId: null, expiresAt: null, summary: null })] }) },
  play: async () => { await howMuch(); await see("switched off"); },
};
export const QuoteLost: Story = {
  parameters: { world: world({ replies: [lost(/quote$/)] }) },
  play: async () => { await howMuch(); await see("No response from the server"); },
};
export const DoNotSend: Story = {
  parameters: { world: world({ replies: [ok(/quote$/, { ...quote, summary: { ...quote.summary!, payee: data.other } })] }) },
  play: async () => { await howMuch(); await see("Do not send anything"); },
};
export const ConnectWallet: Story = { play: async () => { await howMuch(); await see("Connect your wallet"); } };
export const NoWalletFound: Story = { parameters: { wallet: null }, play: async () => { await howMuch(); await see("No wallet was found"); } };
export const WalletRefused: Story = {
  parameters: { wallet: { connect: "refuses" } },
  play: async () => { await connected(); await see("You declined in your wallet"); },
};
export const WrongChain: Story = { parameters: { wallet: { chainId: 1 } }, play: async () => { await connected(); await see("on another chain"); } };
export const TooLittleUsdc: Story = { parameters: { wallet: { units: 1_000_000n } }, play: async () => { await connected(); await see("Not enough USDC"); } };
export const NoGas: Story = { parameters: { wallet: { native: 25_000_000n * 10n ** 12n } }, play: async () => { await connected(); await see("for the fee"); } };
export const BalanceNotRead: Story = { parameters: { wallet: { readable: false } }, play: async () => { await connected(); await see("Not known"); } };
export const ReadyToApprove: Story = { play: async () => { await connected(); await see("Approve 25 USDC"); } };
export const ApprovalRefused: Story = {
  parameters: { wallet: { approve: "refuses" } },
  play: async () => { await connected(); await press("Approve 25 USDC"); await see("Nothing was sent"); },
};
export const ApprovedNotSent: Story = {
  parameters: { world: world({ local: kept(approved) }), wallet: { allowance: 25_000_000n } },
  play: async () => { await press(/Connect/); await see("Approved. No money has left"); },
};
export const BurnRefused: Story = {
  parameters: { world: world({ local: kept(approved) }), wallet: { allowance: 25_000_000n, burn: "refuses" } },
  play: async () => { await press(/Connect/); await press("Send 25 USDC"); await see("Nothing was sent"); },
};
export const AnotherAccount: Story = {
  parameters: { world: world({ local: kept(approved) }), wallet: { account: OTHER_ADDRESS } },
  play: async () => { await press(/Connect/); await see("Switch back to"); },
};
export const WaitingInWallet: Story = {
  parameters: { world: world({ local: kept(approved) }), wallet: { allowance: 25_000_000n, burn: "silent" } },
  play: async () => { await press(/Connect/); await press("Send 25 USDC"); await see("Confirm in your wallet"); },
};
export const TimeRanOut: Story = { parameters: { world: world({ local: kept(), now: (quote.expiresAt! - 60) * 1000 }) } };
export const NotKnownIfSent: Story = { parameters: { world: world({ local: kept({ ...approved, phase: "sending" }) }) } };
export const NotKnownTimeOver: Story = { parameters: { world: world({ local: kept({ ...approved, phase: "sending" }), now: (quote.expiresAt! + 60) * 1000 }) } };
export const SentByAnotherWallet: Story = {
  parameters: { wallet: null },
  play: async () => {
    await howMuch();
    await userEvent.click(await panel().findByText("Use another wallet"));
    await press("Show the two calls");
    await see("Send each once");
  },
};
const sent = kept({ ...approved, phase: "sent", burnHash: HASH });
export const OnItsWay: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("AWAITING_ATTESTATION")] }) } };
export const Late: Story = { parameters: { world: world({ local: kept({ ...approved, phase: "sent", burnHash: HASH, at: now - 3600_000 }), arrivals: [arrival("AWAITING_ATTESTATION")] }) } };
export const NotAccepted: Story = {
  parameters: { world: world({ local: sent, arrivals: [arrival("SOURCE_REJECTED", { sources: [{ txHash: HASH, state: "REJECTED", reason: "X", destinationTxHash: null }] })] }) },
};
export const ComingBack: Story = {
  parameters: { world: world({ local: sent, arrivals: [arrival("RECOVERY_NEEDED", { outlook: "It could not be delivered as planned. It goes back to your account." })] }) },
};
export const CameBack: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("RECOVERED", { recoveries: [{ txHash: "4".repeat(64), atoms: "250000000" }] })] }) } };
export const Arrived: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("CREDITED", { creditedAtoms: "250000000", creditTxHash: "9".repeat(64) })] }) } };
export const ArrivedAmountNotRead: Story = { parameters: { world: world({ local: sent, arrivals: [arrival("CREDITED")] }) } };
export const StartedElsewhere: Story = { parameters: { world: world({ arrivals: [arrival("AWAITING_SOURCE", { sources: [] })] }) } };
export const NoteDamaged: Story = { parameters: { world: world({ local: { [`sync.from-chain.${account}`]: "{" } }) } };
export const SpedUp: Story = {
  parameters: { world: world({ local: sent, arrivals: [arrival("BRIDGING", { sources: [{ txHash: HASH, state: "SUBMITTED", reason: null, destinationTxHash: null }] })] }) },
  play: async () => { await userEvent.click(await panel().findByText("Sped up or replaced it?")); await see("Give the new hash"); },
};
export const Phone: Story = { ...ReadyToApprove, globals: { viewport: { value: "phone", isRotated: false } } };
