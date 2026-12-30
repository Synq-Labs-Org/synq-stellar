import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { longPerson, me } from "../../.storybook/people.ts";
import { Face } from "./Person.tsx";

const meta = {
  title: "UI/Face",
  component: Face,
  parameters: { docs: { description: { component:
    "A person's photo, or a coloured initial when there is none or it cannot be read. Always beside the written name." } } },
  args: { person: me, size: 48 },
} satisfies Meta<typeof Face>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Small: Story = { args: { person: longPerson, size: 24 } };
/** A photo that cannot be read (here there is no server to read it from) becomes the initial. */
export const PhotoCannotBeRead: Story = {
  args: { person: { ...me, photo: 1 } },
  play: async ({ canvasElement }) => { await waitFor(() => expect(canvasElement.querySelector(".avatar")).not.toBeNull()); },
};
