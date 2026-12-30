import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { RAVI, uuid } from "../../.storybook/example.ts";
import { longPerson, peopleLive, somePeople } from "../../.storybook/people.ts";
import { Who } from "./RequestCards.tsx";

const meta = {
  title: "Wallet and payments/Who",
  component: Who,
  parameters: { docs: { description: { component: "A contact by name and username, so that two people with one name can be told apart. Somebody who is not a contact is never named." } } },
  args: { people: peopleLive(), id: RAVI },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof Who>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsTheUsername: Story = {
  name: "Shows the username",
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("@ravi")).toBeVisible()); },
};
export const NotAContact: Story = { args: { id: uuid("0") } };
export const ListNotReadYet: Story = { args: { people: peopleLive(null, { loading: true }) } };
export const LongName: Story = { args: { people: peopleLive({ ...somePeople, contacts: [longPerson] }), id: longPerson.userId } };
