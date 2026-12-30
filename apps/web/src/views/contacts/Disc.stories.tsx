import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { longPerson, me, mei } from "../../../.storybook/people.ts";
import { Disc } from "./Disc.tsx";

const meta = {
  title: "Contacts/Disc",
  component: Disc,
  parameters: { docs: { description: { component: "A person's photo, or their initial on their star's colour. Always write the name beside it: it is hidden from screen readers." } } },
  args: { person: me, size: 56 },
} satisfies Meta<typeof Disc>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsTheInitial: Story = {
  name: "Shows the initial",
  play: async ({ canvasElement }) => { await expect(canvasElement.querySelector(".disc")).toHaveAttribute("data-initial", "A"); },
};
export const Another: Story = { args: { person: mei } };
export const NoLetterInTheName: Story = { args: { person: { ...longPerson, displayName: "· · ·" } } };
