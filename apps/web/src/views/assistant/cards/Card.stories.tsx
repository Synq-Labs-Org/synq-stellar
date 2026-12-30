import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { Card } from "./Card.tsx";
import { coinUsdc, lookBackDefault, moodFear, unknownCoinWithAddress } from "./market-fixtures.ts";
import { OPTIONS_DEFAULT, STORY_GROUP, STORY_TURN } from "./options-story-data.ts";

const meta = {
  title: "Sync/Answer card",
  component: Card,
  args: { card: OPTIONS_DEFAULT, turnId: STORY_TURN, groupId: STORY_GROUP, live: false },
  argTypes: { card: { control: false } },
  parameters: { docs: { description: { component: "Picks the drawing for each kind of answer. Every card says on its first line whether it is about test money or the real market." } } },
  decorators: [width(1014)],
} satisfies Meta<typeof Card>;
export default meta;
type Story = StoryObj<typeof meta>;

const first = (words: string): NonNullable<Story["play"]> => async ({ canvas }) => { await expect(canvas.getByText(words)).toBeVisible(); };

export const Options: Story = { play: first("Test money") };
export const PastPrices: Story = { args: { card: lookBackDefault }, play: first("Real market") };
export const Coin: Story = { args: { card: coinUsdc }, play: first("Real market") };
export const UnknownCoin: Story = { args: { card: unknownCoinWithAddress } };
export const Mood: Story = { args: { card: moodFear }, play: first("Real market") };
