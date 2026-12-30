import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { CoinOrbs } from "./CoinOrbs.tsx";
import { places } from "./holdings.ts";
import { balances } from "../decisions-tab/story-data.ts";
import "../strategies-tab.css";

const read = (usdc?: [string, string], xlm?: string) => places("MIXED", balances(usdc, xlm) as never);
const meta = {
  title: "Strategies/Coin orbs",
  component: CoinOrbs,
  args: { places: read(), beads: true },
  parameters: { docs: { description: { component: "Each coin as cash or lent. Tap one to see where it is." } } },
  decorators: [width(720)],
} satisfies Meta<typeof CoinOrbs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const CashAndLent: Story = {};
export const LentOpened: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: /180\s*lent/ })); } };
export const AllCash: Story = { args: { places: read(["4800000000", "0"]), beads: false } };
export const Empty: Story = { args: { places: read(["0", "0"], "0"), beads: false } };
export const NotKnown: Story = { args: { places: places("MIXED", null), beads: false } };
export const OnlyXlm: Story = { args: { places: places("XLM_ONLY", balances() as never), beads: false } };
export const VeryLargeAndSmall: Story = { args: { places: read(["9223372036854775807", "1"], "1") } };
/** The figures of a group that has been lending for a while, on a phone: cut inside the orb, whole in its label. */
export const LongAmounts: Story = {
  args: { places: read(["89940002", "53909997"], "449250454") },
  decorators: [width(358)],
  play: async ({ canvas, userEvent }) => {
    const lent = canvas.getByRole("button", { name: /5\.3909997\s*lent/ });
    await expect(lent.querySelector(".strategy-amount")).toHaveTextContent(/^5\.39$/);
    await userEvent.click(lent);
    await expect(canvas.getByText("5.3909997 USDC")).toBeVisible();
  },
};
