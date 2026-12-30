import type { Meta, StoryObj } from "@storybook/react-vite";
import type { WalletSendDto } from "@sync-stellar/schemas";
import { expect, fn, waitFor } from "storybook/test";
import { never, ok, refused, SIGNED, TX } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { asked } from "../../.storybook/world.ts";
import { WalletSend } from "./WalletSend.tsx";

const ID = "ab".repeat(32);
const made = SIGNED.walletSend;
const view = (over: Partial<WalletSendDto> = {}): WalletSendDto => ({
  id: ID, state: "BUILT", reason: null, source: made.source, destination: made.destination, personId: null, asset: "XLM", amountAtoms: "15000000",
  operation: "PAYMENT", maxFeeStroops: "10000", chargedStroops: null, expiresAt: new Date(SIGNED.now + 300_000).toISOString(), txHash: TX,
  mayStillLand: true, unsignedXdr: made.unsignedXdr, ...over,
});
const CANCEL = /\/wallet-sends\/[0-9a-f]+\/cancel$/;
const READ = /\/wallet-sends\/[0-9a-f]+$/;
const world = (over: Partial<WalletSendDto> = {}) => ({ now: SIGNED.now, replies: [ok(CANCEL, view({ state: "CANCELLED" })), ok(READ, view(over))] });

const meta = {
  title: "Wallet and payments/WalletSend",
  component: WalletSend,
  parameters: { world: world(), docs: { description: { component:
    "One payment a linked wallet signs and pays for. It reads the transaction itself and offers nothing to sign if it is not what is shown." } } },
  decorators: [width(520)],
  args: {
    send: { id: ID, expected: { source: made.source, destination: made.destination, asset: "XLM", atoms: "15000000", createAccount: false } },
    onClose: fn(),
  },
  argTypes: { send: { control: false } },
} satisfies Meta<typeof WalletSend>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const CancelsBeforeSigning: Story = {
  name: "Cancels before signing",
  play: async ({ canvas, userEvent }) => {
    await expect(await canvas.findByRole("button", { name: "Sign in your wallet" })).toBeEnabled();
    await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(asked.filter((a) => CANCEL.test(a.path))).toHaveLength(1));
  },
};
export const Reading: Story = { parameters: { world: { now: SIGNED.now, replies: [never(READ)] } } };
export const NotRead: Story = {
  parameters: { world: { now: SIGNED.now, replies: [refused(READ, "INTERNAL", 500)] } },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Close" }));
    await expect(args.onClose).toHaveBeenCalled();
  },
};
/** The server built a payment of another amount: the check runs, and there is nothing to press. */
export const CheckRefuses: Story = {
  parameters: { world: world({ unsignedXdr: SIGNED.walletSendOther.unsignedXdr }) },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("alert")).toHaveTextContent("is not the payment shown");
    await expect(canvas.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
  },
};
export const Offline: Story = { parameters: { world: { ...world(), offline: true } } };
export const MayStillGoThrough: Story = {
  parameters: { world: world({ state: "UNKNOWN", unsignedXdr: null }) },
  play: async ({ canvas }) => {
    await waitFor(async () => expect(await canvas.findByText("May still go through.")).toBeVisible());
    await expect(canvas.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
  },
};
export const CancelledButStillPossible: Story = { parameters: { world: world({ state: "CANCELLED", unsignedXdr: null }) } };
export const Confirmed: Story = { parameters: { world: world({ state: "CONFIRMED", mayStillLand: false, unsignedXdr: null }) } };
export const DidNotGoThrough: Story = { parameters: { world: world({ state: "FAILED", mayStillLand: false, chargedStroops: "100", unsignedXdr: null }) } };
export const OpeningAnAccount: Story = { parameters: { world: world({ operation: "CREATE_ACCOUNT", state: "SUBMITTED", unsignedXdr: null }) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
