import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { longPerson, ravi } from "../../.storybook/people.ts";
import { Pill } from "./components.tsx";
import { PersonRow } from "./Person.tsx";

const add = fn().mockName("add");
const meta = {
  title: "UI/PersonRow",
  component: PersonRow,
  parameters: { docs: { description: { component:
    "One person on a row, with a note under the name and actions at the end. Use it in lists of people, not as a heading." } } },
  args: { person: ravi, note: <span className="muted">Contacts since March</span>, children: <Pill kind="sur" onClick={add}>Add</Pill> },
  argTypes: { children: { control: false }, note: { control: false } },
} satisfies Meta<typeof PersonRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AddsThePerson: Story = {
  name: "Adds the person",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Add" }));
    await expect(add).toHaveBeenCalled();
  },
};
export const NameOnly: Story = { args: { note: undefined, children: undefined } };
export const LongName: Story = { args: { person: longPerson } };
export const Phone: Story = { ...LongName, globals: { viewport: { value: "phone", isRotated: false } } };
