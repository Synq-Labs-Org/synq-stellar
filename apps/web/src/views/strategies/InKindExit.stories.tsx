import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { contract, EVERYTHING, GROUP, never, ok, refused } from "../../../.storybook/example.ts";
import { width } from "../../../.storybook/frames.tsx";
import type { World } from "../../../.storybook/world.ts";
import { InKindExit } from "./InKindExit.tsx";
import "../../styles/strategies.css";

const PATH = /\/strategies\/in-kind$|\/in-kind$/;
const found = (over: object = {}) => ({
  vault: contract("A"), account: contract("B"), freeShares: "10000000", lockedShares: "0", baseAtoms: "250000000", refused: null,
  tokens: [{ receipt: contract("C"), symbol: "PT-USDC", decimals: 7, amountAtoms: "1000000000", movable: true }], ...over,
});
const world = (over: object = {}): World => ({ replies: [ok(PATH, found(over))] });

const meta = {
  title: "Strategies/InKindExit",
  component: InKindExit,
  args: { groupId: GROUP, onClose: fn() },
  parameters: { world: world(), docs: { description: { component: "Leaving with a share of each token the group holds: what would arrive, then the one place that signs. Nothing is sold." } } },
  decorators: [width(560)],
} satisfies Meta<typeof InKindExit>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ClosesTheReview: Story = {
  name: "Closes the review",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Close" }));
    await expect(args.onClose).toHaveBeenCalled();
  },
};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(PATH, "INTERNAL", 500)] } } };
export const Debt: Story = { parameters: { world: world({ refused: "DEBT" }) } };
export const NoShare: Story = { parameters: { world: world({ refused: "NO_SHARES", freeShares: "0" }) } };
export const ATokenWillNotMove: Story = {
  parameters: { world: world({ tokens: [{ receipt: contract("C"), symbol: "PT-USDC", decimals: 7, amountAtoms: "1000000000", movable: false }] }) },
  play: async ({ canvas, userEvent }) => {
    const sign = await canvas.findByRole("button", { name: "Review and sign" });
    await expect(sign).toBeDisabled();
    await userEvent.click(canvas.getByRole("checkbox", { name: "Give up my share of PT-USDC" }));
    await expect(sign).toBeEnabled();
  },
};
