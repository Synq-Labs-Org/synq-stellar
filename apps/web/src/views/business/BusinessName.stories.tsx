import type { Meta, StoryObj } from "@storybook/react-vite";
import { LONG_BUSINESS } from "../../../.storybook/invoices.ts";
import { width } from "../../../.storybook/frames.tsx";
import { BusinessName } from "./parts.tsx";
import "../../styles/business.css";

const meta = {
  title: "Business/BusinessName",
  component: BusinessName,
  args: { name: "Ada Studio", heading: false },
  parameters: { docs: { description: { component: "A business's name with the words that nobody has checked it. Use it wherever a business is named; do not print the bare name." } } },
  decorators: [width(420)],
} satisfies Meta<typeof BusinessName>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AsHeading: Story = { args: { heading: true } };
export const LongName: Story = { args: { name: LONG_BUSINESS } };
export const HiddenMarks: Story = { args: { name: "Ada\u202e Studio" } };
