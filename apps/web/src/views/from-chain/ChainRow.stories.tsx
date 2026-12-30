import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../.storybook/frames.tsx";
import type { Arrival } from "./useFromChain.ts";
import { ChainRow } from "./ChainRow.tsx";

const arrival: Arrival = {
  id: "ab".repeat(32), kind: "PERSONAL", state: "CREDITED", claimId: "cd".repeat(32), amountAtoms: "250000000", minReceivedAtoms: "250000000",
  recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", payee: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  recovery: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", expiresAt: null,
  sources: [{ txHash: `0x${"3".repeat(64)}`, state: "MINTED", reason: null, destinationTxHash: null }],
  creditTxHash: "9".repeat(64), creditedAtoms: "250000000", recoveries: [], note: null, outlook: null, createdAt: "2026-12-28T11:00:00.000Z",
};

const meta = {
  title: "Wallet and payments/From another chain line",
  component: ChainRow,
  args: { arrival, open: false, onToggle: () => {} },
  decorators: [(Story) => <ul className="activity-list"><Story /></ul>, width(520)],
} satisfies Meta<typeof ChainRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Opened: Story = { args: { open: true } };
export const AmountNotRead: Story = { args: { arrival: { ...arrival, creditedAtoms: null } } };
export const OnItsWay: Story = { args: { arrival: { ...arrival, state: "AWAITING_ATTESTATION", creditTxHash: null, creditedAtoms: null }, open: true } };
export const ComingBack: Story = { args: { arrival: { ...arrival, state: "RECOVERY_NEEDED", creditTxHash: null, creditedAtoms: null } } };
export const CameBack: Story = { args: { arrival: { ...arrival, state: "RECOVERED", creditTxHash: null, creditedAtoms: null, recoveries: [{ txHash: "4".repeat(64), atoms: "250000000" }] }, open: true } };
export const AddedToAGroup: Story = { args: { arrival: { ...arrival, kind: "GROUP" }, open: true } };
