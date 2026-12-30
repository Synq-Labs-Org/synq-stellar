import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { width } from "../../.storybook/frames.tsx";
import { longPerson, ravi } from "../../.storybook/people.ts";
import { Inviter } from "./Auth.tsx";

const meta = {
  title: "Sign-in and account/Inviter",
  component: Inviter,
  parameters: { docs: { description: { component: "Who sent the invite link, to somebody who has not signed up. It says what signing up will send them." } } },
  decorators: [width(420)],
  args: { sender: ravi },
  argTypes: { note: { control: false } },
} satisfies Meta<typeof Inviter>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ExplainsTheContactRequest: Story = {
  name: "Explains the contact request",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText(/contact request/)).toBeVisible()); },
};
export const LongName: Story = { args: { sender: longPerson } };
