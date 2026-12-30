import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { all, NOW } from "../../../test/strategies/fixtures.ts";
import { page } from "../../../.storybook/frames.tsx";
import { Strategies } from "./Strategies.tsx";

const meta = {
  title: "Strategies/Strategies",
  component: Strategies,
  args: { now: NOW, ...all, onRetry: fn(), onLeaveInKind: fn() },
  argTypes: { holdings: { control: false }, proposal: { control: false }, schedules: { control: false }, research: { control: false }, runs: { control: false }, rates: { control: false }, recurring: { control: false } },
  parameters: { layout: "fullscreen", docs: { description: { component: "All the strategy screens together. It reads nothing itself; a part with no data says it is unavailable." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Strategies>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NothingProvided: Story = { render: (args) => <Strategies now={args.now} /> };
