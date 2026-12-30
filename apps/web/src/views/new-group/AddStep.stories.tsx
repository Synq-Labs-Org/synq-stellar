import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ADA, EVERYTHING, GROUP, json, never, ok, refused, SIXTEEN, uuid } from "../../../.storybook/example.ts";
import { view } from "../../../.storybook/frames.tsx";
import { contactOf, emptyPeople, peopleLive, somePeople } from "../../../.storybook/people.ts";
import { asked, type Reply, type World } from "../../../.storybook/world.ts";
import { AddStep } from "./AddStep.tsx";
import "./new-group.css";

const DETAIL = /\/v1\/groups\/[^/]+$/;
const INVITE = /\/invitations$/;
const detail = ok(DETAIL, {
  group: { id: GROUP, chainGroupId: "ab".repeat(32), name: "Lisbon trip fund", createdBy: ADA },
  members: [{ userId: ADA, displayName: "Ada Example", role: "CREATOR", smartAccount: null }],
});
const world = (invite: Reply = ok(INVITE, { invitationId: uuid("9") })): World => ({ replies: [invite, detail] });
const sixteen = { ...somePeople, contacts: SIXTEEN.slice(1).map((m, i) => contactOf(m.userId, `member${i + 2}`, m.displayName)) };

const meta = {
  title: "New group/AddStep",
  component: AddStep,
  args: { groupId: GROUP, me: ADA, people: peopleLive(), onDone: fn() },
  argTypes: { people: { control: false } },
  parameters: { ...view(world(), 700), docs: { description: { component: "The last question of a new group: pick contacts and invite them. Only contacts can be asked, and they join when they accept. Do not use it on an existing group; the members page does that." } } },
  decorators: [(Story) => <div className="new-flow"><Story /></div>],
} satisfies Meta<typeof AddStep>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { args: { people: peopleLive(null, { loading: true }) }, parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(DETAIL, "INTERNAL", 500)] } } };
export const NoContacts: Story = { args: { people: peopleLive(emptyPeople) } };
export const FifteenContacts: Story = { args: { people: peopleLive(sixteen) } };
export const InviteTwo: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /Ravi/ }));
    await userEvent.click(canvas.getByRole("button", { name: /Mei/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Invite 2 people" }));
    await expect(await canvas.findByText("Invitations sent.")).toBeInTheDocument();
    const keys = asked.filter((a) => a.method === "POST").map((a) => a.key);
    await expect(new Set(keys).size).toBe(2);
    await waitFor(() => expect(args.onDone).toHaveBeenCalled(), { timeout: 3000 });
  },
};
/** A lost answer keeps its key, so trying again cannot send a second invitation. */
export const LostThenTriedAgain: Story = {
  parameters: { world: world([INVITE, () => asked.filter((a) => a.method === "POST").length > 1 ? json({ invitationId: uuid("9") }) : Promise.reject(new TypeError("Failed to fetch"))]) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /Ravi/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Invite" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Try again" }));
    await expect(await canvas.findByText("Invitations sent.")).toBeInTheDocument();
    const keys = asked.filter((a) => a.method === "POST").map((a) => a.key);
    await expect(keys).toHaveLength(2);
    await expect(keys[0]).toBe(keys[1]);
  },
};
export const InviteRefused: Story = {
  parameters: { world: world(refused(INVITE, "QUOTA_EXCEEDED", 429)) },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: /Ravi/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Invite" }));
    await waitFor(async () => expect(await canvas.findByText("Not sent")).toBeVisible());
  },
};
