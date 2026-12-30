import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ADA, GROUP, ok, refused, SIXTEEN } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { emptyPeople, peopleLive, somePeople } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { AddPeople } from "./AddPeople.tsx";

const world = { replies: [ok(/\/invitations(\/[^/]+)?(\/withdraw)?$/, { invitationId: "33333333-3333-4333-8333-333333333333" })] };
const members = [{ userId: ADA, displayName: "Ada Example", role: "CREATOR" as const, smartAccount: null }];

const meta = {
  title: "Sign-in and account/AddPeople",
  component: AddPeople,
  parameters: { world, docs: { description: { component: "Inviting your contacts to a group. They join only when they confirm; joining commits no money." } } },
  decorators: [width(520)],
  args: { groupId: GROUP, members, people: peopleLive() },
  argTypes: { members: { control: false }, people: { control: false } },
} satisfies Meta<typeof AddPeople>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const InvitesAContact: Story = {
  name: "Invites a contact",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Invite @ravi" }));
    await waitFor(() => expect(args.people.reload).toHaveBeenCalled());
    await waitFor(() => expect(canvas.getByText(/They join when they confirm/)).toBeVisible());
  },
};
export const Refused: Story = {
  parameters: { world: { replies: [refused(/invitations/, "GROUP_FULL", 409)] } },
  play: async ({ canvas, userEvent }) => { await userEvent.click(canvas.getByRole("button", { name: "Invite @ravi" })); await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible()); await expect(asked.length).toBe(1); },
};
export const NoContacts: Story = { args: { people: peopleLive(emptyPeople) } };
export const AllAlreadyIn: Story = { args: { members: somePeople.contacts.map((c) => ({ userId: c.userId, displayName: c.displayName, role: "MEMBER" as const, smartAccount: null })), people: peopleLive({ ...somePeople, sentInvitations: [] }) } };
export const SixteenMembers: Story = { args: { members: SIXTEEN as never } };
export const Reading: Story = { args: { people: peopleLive(null, { loading: true }) } };
export const NotRead: Story = { args: { people: peopleLive(null, { error: new Error("no answer") }) } };
/** As the members page shows it, under a sheet's own title. */
export const InASheet: Story = { args: { plain: true } };
