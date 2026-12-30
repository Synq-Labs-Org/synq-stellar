import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { ago, ahead } from "../../.storybook/example.ts";
import { Until } from "./Person.tsx";

const meta = {
  title: "UI/Until",
  component: Until,
  parameters: { docs: { description: { component:
    "How long an invitation stays open, in words, with the exact time as its title. Not for a deadline that is signed: that stays a full UTC time." } } },
  args: { at: ahead(6 * 1440) },
  argTypes: { at: { control: "text" } },
} satisfies Meta<typeof Until>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const SaysWhenItEnds: Story = {
  name: "Says when it ends",
  play: async ({ canvasElement }) => { await expect(canvasElement.textContent).not.toBe(""); },
};
export const Soon: Story = { args: { at: ahead(50) } };
export const Past: Story = { args: { at: ago(5) } };
export const NotGiven: Story = { args: { at: undefined } };
