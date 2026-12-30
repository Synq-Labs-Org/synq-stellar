import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { LONG_GROUP } from "../../.storybook/example.ts";
import { PageHeading, Pill } from "./components.tsx";

const meta = {
  title: "UI/PageHeading",
  component: PageHeading,
  parameters: { docs: { description: { component:
    "The one big title of a page, a line under it and what can be done from it. Do not use it inside a page's parts; those are sections." } } },
  args: { title: "Money", lead: "What this group holds and what it may do.", actions: <Pill kind="sur">Refresh</Pill> },
  argTypes: { actions: { control: false } },
} satisfies Meta<typeof PageHeading>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const IsThePagesMainHeading: Story = {
  name: "Is the page's main heading",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByRole("heading", { level: 1, name: "Money" })).toBeVisible()); },
};
export const TitleOnly: Story = { args: { lead: undefined, actions: undefined } };
export const LongTitle: Story = { args: { title: LONG_GROUP } };
export const Phone: Story = { ...LongTitle, globals: { viewport: { value: "phone", isRotated: false } } };
