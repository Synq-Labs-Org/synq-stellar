import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { width } from "../../../../.storybook/frames.tsx";
import { CardFrame, More } from "./Frame.tsx";
import { OptionsCard } from "./OptionsCard.tsx";
import {
  OPTIONS_ALREADY_LENT, OPTIONS_DEFAULT, OPTIONS_LONG_AMOUNT, OPTIONS_MAY_LEND, OPTIONS_NOTHING_HELD, OPTIONS_SINGLE, OPTIONS_STUCK,
  OPTIONS_UNKNOWN, STORY_GROUP, STORY_TURN,
} from "./options-story-data.ts";

const meta = {
  title: "Sync/Options card",
  component: OptionsCard,
  subcomponents: { CardFrame, More },
  args: { card: OPTIONS_DEFAULT, turnId: STORY_TURN, groupId: STORY_GROUP, live: false },
  argTypes: { card: { control: false } },
  parameters: {
    docs: { description: { component: "What the group could do with one coin, drawn in the Orbit look. Nothing here proposes, signs, or sends." } },
    backgrounds: { default: "dark" },
  },
  decorators: [width(1014)],
} satisfies Meta<typeof OptionsCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LiveOrbs: Story = { args: { live: true } };
export const StepMorePowerOpen: Story = {
  args: { initialSelected: 3 },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("link", { name: "Fill the form" })).toBeVisible();
  },
};
export const StepNewRulesOpen: Story = { args: { initialSelected: 1 } };
export const MoreExpanded: Story = { args: { initialSelected: 3, initialMoreOpen: true } };
export const MayLendNow: Story = { args: { card: OPTIONS_MAY_LEND } };
export const AlreadyLentNow: Story = { args: { card: OPTIONS_ALREADY_LENT } };
export const PoolStuck: Story = { args: { card: OPTIONS_STUCK, initialSelected: 3 } };
export const SingleOptionReason: Story = { args: { card: OPTIONS_SINGLE } };
export const NothingHeld: Story = {
  args: { card: OPTIONS_NOTHING_HELD },
  play: async ({ canvas }) => { await expect(canvas.getByText("USDC in cash")).toBeVisible(); await expect(canvas.queryByRole("link")).toBeNull(); },
};
export const UnknownFigures: Story = { args: { card: OPTIONS_UNKNOWN } };
export const LongAmountAndName: Story = { args: { card: OPTIONS_LONG_AMOUNT, initialSelected: 3 } };
export const NoTurnId: Story = { args: { turnId: null, initialSelected: 3 } };
export const ReducedMotion: Story = {
  args: { initialSelected: 3, live: true },
  globals: { motion: "on" },
};

/* Phone (390×844) */
const phone = { decorators: [width(366)], globals: { viewport: { value: "phone", isRotated: false } } };
export const PhoneDefault: Story = { ...phone };
export const PhoneMayLend: Story = { ...phone, args: { card: OPTIONS_MAY_LEND } };
export const PhoneOpened: Story = { ...phone, args: { initialSelected: 3 } };
export const PhonePoolStuck: Story = { ...phone, args: { card: OPTIONS_STUCK, initialSelected: 3 } };
export const PhoneSingleOption: Story = { ...phone, args: { card: OPTIONS_SINGLE } };
export const PhoneLongAmount: Story = { ...phone, args: { card: OPTIONS_LONG_AMOUNT } };
export const PhoneReducedMotion: Story = { ...phone, args: { initialSelected: 3 }, globals: { ...phone.globals, motion: "on" } };
