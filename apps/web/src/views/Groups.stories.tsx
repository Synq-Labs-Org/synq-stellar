import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { EVERYTHING, refused } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { Groups } from "./Groups.tsx";

const meta = {
  title: "Groups/Groups",
  component: Groups,
  parameters: { world: { replies: [refused(EVERYTHING)] }, layout: "fullscreen", docs: { description: { component: "The home page with nothing chosen: a name for a new group, and money still held in groups one has left. Nothing is made here." } } },
  decorators: [page("home")],
} satisfies Meta<typeof Groups>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const CarriesTheName: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Name a new group" }), "Trip{Enter}");
    await expect(location.hash).toBe("#/new");
  },
};
export const NameNotAllowed: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.type(canvas.getByRole("textbox", { name: "Name a new group" }), "Trip\u202e");
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeDisabled();
  },
};
