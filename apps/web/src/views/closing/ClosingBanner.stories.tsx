import type { Meta, StoryObj } from "@storybook/react-vite";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { view, width } from "../../../.storybook/frames.tsx";
import { ClosingBanner } from "./ClosingBanner.tsx";
import * as made from "./made-up.ts";

const STATUS = /\/v1\/me\/closing$/;
const meta = {
  title: "Closing/Banner",
  component: ClosingBanner,
  args: { at: "#/" },
  parameters: { ...view({ replies: [ok(STATUS, made.WAITING)] }, 160), docs: { description: { component: "Shown on every page while an account waits to close. Nothing when there is nothing to say." } } },
  decorators: [width(520)],
} satisfies Meta<typeof ClosingBanner>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NotWaiting: Story = { parameters: { world: { replies: [ok(STATUS, made.OPEN)] } } };
export const Reading: Story = { parameters: { world: { replies: [never(STATUS)] } } };
export const NotKnown: Story = { parameters: { world: { replies: [refused(STATUS, "INTERNAL", 500)] } } };
