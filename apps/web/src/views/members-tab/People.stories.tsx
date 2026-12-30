import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { GROUP } from "../../../.storybook/example.ts";
import { page } from "../../../.storybook/frames.tsx";
import { groupMembers, invitedPeople } from "../../../.storybook/group-people.ts";
import { baseEntries } from "../Members.tsx";
import { People } from "./People.tsx";

const entries = baseEntries({ groupId: GROUP, members: groupMembers, people: invitedPeople, me: groupMembers[0]!.userId, part: () => ({ kind: "none" }) });

const meta = {
  title: "Groups/Members/People",
  component: People,
  args: { groupId: GROUP, members: groupMembers, entries, isCreator: true, people: invitedPeople },
  argTypes: { members: { control: false }, entries: { control: false }, people: { control: false }, actions: { control: false } },
  parameters: { docs: { description: { component: "The members page as a view: faces, the person opened, and adding people. It reads and signs nothing." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof People>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AsMaker: Story = {};
export const AsMember: Story = { args: { isCreator: false } };
export const AddingPeople: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Add people" }));
    await expect(within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Add people" })).toBeVisible();
  },
};
export const APersonOpened: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Ravi/ }));
    await expect(within(canvasElement.ownerDocument.body).getByRole("dialog", { name: "Member" })).toBeVisible();
  },
};
