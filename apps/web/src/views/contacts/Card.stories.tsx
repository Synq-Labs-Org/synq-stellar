import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { ago, GROUP, ok, OTHER, refused } from "../../../.storybook/example.ts";
import { quietActions, skyContact } from "../../../.storybook/contacts.ts";
import { view } from "../../../.storybook/frames.tsx";
import { longPerson, mei, ravi } from "../../../.storybook/people.ts";
import { Card } from "./Card.tsx";

const groups = ok(/\/v1\/groups$/, { groups: [
  { id: GROUP, chainGroupId: "0".repeat(64), name: "Lisbon trip fund", createdBy: ravi.userId, lastMessage: null },
  { id: OTHER, chainGroupId: "1".repeat(64), name: "Studio savings", createdBy: ravi.userId, lastMessage: null },
] });

const meta = {
  title: "Contacts/Card",
  component: Card,
  parameters: { ...view({ replies: [groups] }), docs: { story: { inline: false, iframeHeight: 640 }, description: { component:
    "One person, opened over the contacts sky: message, send money, add to a group, remove or block. Remove and Block ask once." } } },
  decorators: [(Story) => <div className="contacts" data-open=""><Story /></div>],
  args: { person: skyContact(ravi, 2, ago(3)), last: { text: "You paid 5 USDC", at: ago(150) }, sent: [], busy: false, actions: quietActions(), onClose: fn() },
  argTypes: { actions: { control: false } },
  beforeEach: ({ args }) => { Object.values(args.actions).forEach((f) => (f as ReturnType<typeof fn>).mockClear()); },
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const RemovesAContactAfterAsking: Story = {
  name: "Removes a contact after asking",
  play: async ({ args, canvas, userEvent }) => {
    await expect(canvas.getByRole("link", { name: /^Message/ })).toHaveFocus();
    await userEvent.click(canvas.getByRole("button", { name: /^More for/ }));
    await userEvent.click(canvas.getByRole("button", { name: /^Remove/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Remove" }));
    await expect(args.actions.remove).toHaveBeenCalled();
  },
};
export const EscapeGoesBack: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^More for/ }));
    await expect(canvas.getByRole("button", { name: "Add to a group" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvas.getByRole("link", { name: /^Message/ })).toBeVisible());
  },
};
export const AddToAGroup: Story = {
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^More for/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Add to a group" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Invite to Studio savings" }));
    await waitFor(() => expect(args.actions.invite).toHaveBeenCalled());
  },
};
export const GroupsNotRead: Story = {
  parameters: { world: { replies: [refused(/\/v1\/groups$/, "INTERNAL", 500)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^More for/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Add to a group" }));
    await waitFor(async () => expect(await canvas.findByRole("button", { name: "Try again" })).toBeVisible());
  },
};
export const NeverMessaged: Story = { args: { person: skyContact(mei), last: null } };
export const LongName: Story = { args: { person: skyContact(longPerson), last: { text: "w".repeat(200), at: ago(3) } } };
export const Busy: Story = { args: { busy: true } };
export const Phone: Story = { ...LongName, globals: { viewport: { value: "phone", isRotated: false } } };
