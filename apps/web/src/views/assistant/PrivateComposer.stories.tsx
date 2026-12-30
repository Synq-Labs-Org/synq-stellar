import type { Meta, StoryObj } from "@storybook/react-vite";
import { fn } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { PrivateComposer } from "./Composers.tsx";

const meta = {
  title: "Sync/Private box",
  component: PrivateComposer,
  args: { value: "", onChange: fn(), onAsk: fn(), busy: false, error: null },
  parameters: { docs: { description: { component: "The box whose words only their writer sees. It has no way to post to the group." } } },
  decorators: [width(560)],
} satisfies Meta<typeof PrivateComposer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};
export const Written: Story = { args: { value: "what is my share?" } };
export const Asking: Story = { args: { value: "what is my share?", busy: true } };
export const Refused: Story = { args: { value: "what is my share?", error: "Today's limit is reached. Everything else works." } };
