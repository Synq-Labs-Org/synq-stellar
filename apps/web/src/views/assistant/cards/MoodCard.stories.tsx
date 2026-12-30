import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../../.storybook/frames.tsx";
import { MoodCard } from "./MoodCard.tsx";
import { moodFear, moodGreed, moodNeutral, moodStale, moodUnknown } from "./market-fixtures.ts";

const meta = {
  title: "Sync/Assistant/Mood card",
  component: MoodCard,
  args: { card: moodFear },
  argTypes: { card: { control: false } },
  decorators: [width(640)],
} satisfies Meta<typeof MoodCard>;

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
export const Neutral: Story = {
  args: { card: moodNeutral },
};
export const ExtremeGreed: Story = {
  args: { card: moodGreed },
};
export const NotKnown: Story = {
  args: { card: moodUnknown },
};
export const OlderFigureNotKnown: Story = {
  args: { card: moodStale },
};
