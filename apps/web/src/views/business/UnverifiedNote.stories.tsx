import type { Meta, StoryObj } from "@storybook/react-vite";
import { width } from "../../../.storybook/frames.tsx";
import { UnverifiedNote } from "./parts.tsx";

const meta = {
  title: "Business/UnverifiedNote",
  component: UnverifiedNote,
  parameters: { docs: { description: { component: "The standing warning that a business's name is not verified. It belongs where somebody may pay; it takes no props." } } },
  decorators: [width(420)],
} satisfies Meta<typeof UnverifiedNote>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
