import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { uuid } from "../../.storybook/example.ts";
import { peopleLive } from "../../.storybook/people.ts";
import { HUGE, receipt } from "../../.storybook/requests.ts";
import { ReceiptCard } from "./RequestCards.tsx";

const meta = {
  title: "Wallet and payments/ReceiptCard",
  component: ReceiptCard,
  parameters: { docs: { description: { component: "Money that moved, read from the ledger. It is always Confirmed; never use it for a payment still on its way." } } },
  args: { receipt: receipt(), people: peopleLive() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof ReceiptCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LinksToTheReceipt: Story = {
  name: "Links to the receipt",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("link", { name: "Receipt" })).toBeVisible()); },
};
export const Received: Story = { args: { receipt: receipt({ direction: "RECEIVED" }) } };
export const NotAContact: Story = { args: { receipt: receipt({ personId: null }) } };
export const UnknownAsset: Story = { args: { receipt: receipt({ assetId: "stellar:other", personId: uuid("0") }) } };
export const LargestAmount: Story = { args: { receipt: receipt({ amountAtoms: HUGE }) }, globals: { viewport: { value: "phone", isRotated: false } } };
