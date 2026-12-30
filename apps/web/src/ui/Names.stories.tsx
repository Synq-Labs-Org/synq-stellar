import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { width } from "../../.storybook/frames.tsx";
import { longPerson, me, noor } from "../../.storybook/people.ts";
import { Names } from "./Person.tsx";

const meta = {
  title: "UI/Names",
  component: Names,
  parameters: { docs: { description: { component:
    "A person's chosen name and username together, so that two people with the same name can be told apart. Names are strangers' text and are isolated." } } },
  decorators: [width(320)],
  args: { person: me },
} satisfies Meta<typeof Names>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const NoUsername: Story = { args: { person: noor }, play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("No username yet")).toBeVisible()); } };
export const Long: Story = { args: { person: longPerson } };
export const RightToLeft: Story = { args: { person: { username: "maryam", displayName: "مريم المثال" } } };
