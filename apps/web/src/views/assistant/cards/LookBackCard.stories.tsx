import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { LookBackCard } from "./LookBackCard.tsx";
import {
  lookBackCloseDates, lookBackDefault, lookBackLaterStretch, lookBackLongAmount, lookBackNoFall, lookBackNoGraph, lookBackTwoSourcesOnly,
} from "./market-fixtures.ts";

const meta = {
  title: "Sync/Assistant/Past prices card",
  component: LookBackCard,
  args: { card: lookBackDefault },
  argTypes: { card: { control: false } },
  decorators: [width(820)],
} satisfies Meta<typeof LookBackCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DefaultDesktop: Story = {};
export const Phone: Story = {
  decorators: [width(390)],
  parameters: { viewport: { defaultViewport: "phone" } },
};
export const Narrow320: Story = {
  decorators: [width(320)],
};
export const ReducedMotion: Story = {
  globals: { motion: "on" },
};
export const NeverBelowHigh: Story = {
  args: { card: lookBackNoFall },
};
export const NoGraph: Story = {
  args: { card: lookBackNoGraph },
};
export const LaterStretchWarning: Story = {
  args: { card: lookBackLaterStretch },
};
export const LongAmount: Story = {
  args: { card: lookBackLongAmount },
};
export const LongAmountPhone: Story = {
  args: { card: lookBackLongAmount },
  decorators: [width(390)],
  parameters: { viewport: { defaultViewport: "phone" } },
};
export const TwoSourcesOnly: Story = {
  args: { card: lookBackTwoSourcesOnly },
};
export const CloseDates: Story = {
  args: { card: lookBackCloseDates },
};
