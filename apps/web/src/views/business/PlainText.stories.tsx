import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { width } from "../../../.storybook/frames.tsx";
import { PlainText } from "./parts.tsx";
import "../../styles/business.css";

const meta = {
  title: "Business/PlainText",
  component: PlainText,
  args: { text: "Logo design", block: false },
  parameters: { docs: { description: { component: "Another person's words, as plain text with their direction kept apart. Use it for titles and descriptions someone else wrote; never as markup." } } },
  decorators: [width(420)],
} satisfies Meta<typeof PlainText>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Lines: Story = { args: { block: true, text: "Two rounds of changes.\nFinal files in PNG and SVG." } };
export const MarkupStaysText: Story = {
  args: { text: "<b>not bold</b>" },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("<b>not bold</b>")).toBeVisible()); },
};
export const RightToLeft: Story = { args: { text: "עיצוב לוגו 42" } };
