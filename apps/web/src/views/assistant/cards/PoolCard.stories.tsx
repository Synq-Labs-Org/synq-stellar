import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { PoolCard } from "./PoolCard.tsx";
import {
  poolBlocked, poolEmergency, poolExchange, poolFiguresMissing, poolGroup, poolHuge, poolLongWords, poolOld, poolReviewed,
  poolEmpty, poolTiny, poolUnknown, poolUnreadable,
} from "./market-fixtures.ts";

const meta = {
  title: "Sync/Assistant/Pool card",
  component: PoolCard,
  args: { card: poolReviewed },
  argTypes: { card: { control: false } },
  parameters: { docs: { description: { component: "One reviewed or unknown pool. A circle's area is its share of what was put in. The look-up behind it is switched off in the app." } } },
  decorators: [width(680)],
} satisfies Meta<typeof PoolCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Reviewed: Story = {};
export const Moving: Story = { args: { card: poolReviewed, live: true } };
export const GroupAndTwoCoins: Story = { args: { card: poolGroup } };
export const NothingFree: Story = { args: { card: poolBlocked } };
export const ExchangePool: Story = { args: { card: poolExchange } };
export const EmergencyModeAndLoss: Story = { args: { card: poolEmergency } };
export const NoRecord: Story = { args: { card: poolUnknown } };
export const Unreadable: Story = { args: { card: poolUnreadable } };
export const FiguresNotKnown: Story = { args: { card: poolFiguresMissing } };
export const OldReading: Story = { args: { card: poolOld } };
export const VeryLargeNumbers: Story = { args: { card: poolHuge } };
export const NobodyPutAnythingIn: Story = { args: { card: poolEmpty } };
export const VerySmallNumbers: Story = { args: { card: poolTiny } };
export const LongWords: Story = { args: { card: poolLongWords } };
export const MoreOpened: Story = {
  name: "Opens More",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("More"));
    await expect(canvas.getByText(/Earlier Blend pools lost funds/)).toBeVisible();
  },
};
export const Phone: Story = { decorators: [width(390)] };
export const PhoneNothingFree: Story = { args: { card: poolBlocked }, decorators: [width(390)] };
export const Narrow320: Story = { args: { card: poolHuge }, decorators: [width(320)] };
