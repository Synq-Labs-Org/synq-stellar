import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { GROUP, never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { health, market, redemption, vaultView } from "../../.storybook/vault.ts";
import { Vault } from "./Vault.tsx";

const VAULT = /\/vault$/;
const MARKET = /\/market$/;
const world = { replies: [ok(VAULT, vaultView()), ok(MARKET, market()), ok(/\/redemptions$/, { redemptions: [redemption()] }), health()] };
const failing = (...replies: typeof world.replies) => ({ replies: [...replies, ...world.replies] });

const meta = {
  title: "Wallet and payments/Vault",
  component: Vault,
  parameters: { ...view(world, 900), docs: { story: { inline: false, iframeHeight: 900 }, description: { component:
    "A group's Money page: what is in the pool, your share, your withdrawals and the market read. A review takes the whole page." } } },
  args: { groupId: GROUP, revision: "0" },
} satisfies Meta<typeof Vault>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const HoldsBackRepaymentUntilFilledIn: Story = {
  name: "Holds back repayment until filled in",
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("In the pool");
    await userEvent.click(canvas.getByText("Repay debt"));
    await expect(canvas.getByRole("button", { name: "Review repayment" })).toBeDisabled();
  },
};
export const Reading: Story = { parameters: { world: { replies: [never(VAULT), never(MARKET), never(/\/redemptions$/), health()] } } };
export const NotRead: Story = { parameters: { world: failing(refused(VAULT, "INTERNAL", 500), refused(MARKET, "INTERNAL", 500)) } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
