import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { ago } from "../../../.storybook/example.ts";
import { quietActions } from "../../../.storybook/contacts.ts";
import { somePeople } from "../../../.storybook/people.ts";
import { WaitRow, waitsOf } from "./Waiting.tsx";

const [request, invitation] = waitsOf(somePeople);

const meta = {
  title: "Contacts/WaitRow",
  component: WaitRow,
  parameters: { docs: { description: { component: "One thing waiting for you: a request to be a contact, or an invitation to a group, with its own buttons." } } },
  decorators: [(Story) => <div className="contacts"><div className="waiting-one"><Story /></div></div>],
  args: { wait: request!, busy: false, actions: quietActions() },
  argTypes: { actions: { control: false }, wait: { control: false } },
  beforeEach: ({ args }) => { Object.values(args.actions).forEach((f) => (f as ReturnType<typeof fn>).mockClear()); },
} satisfies Meta<typeof WaitRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const AcceptsARequest: Story = {
  name: "Accepts a request",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Accept/ }));
    await expect(args.actions.accept).toHaveBeenCalled();
  },
};
export const Invitation: Story = {
  args: { wait: invitation! },
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Join/ }));
    await expect(args.actions.join).toHaveBeenCalled();
  },
};
export const InvitationExpired: Story = {
  args: { wait: { kind: "invitation", key: "old", item: { ...somePeople.invitations[0]!, expiresAt: ago(5) } } },
  play: async ({ canvas }) => { await expect(canvas.getByRole("button", { name: /^Join/ })).toBeDisabled(); },
};
export const Busy: Story = { args: { busy: true } };
/** A euro group says what the coin's issuer can do before the person joins. */
export const InvitationToAEuroGroup: Story = {
  name: "Invitation to a euro group",
  args: { wait: { kind: "invitation", key: "euro", item: { ...somePeople.invitations[0]!, holds: "EURC_ONLY" } } },
  play: async ({ canvas }) => { await expect(canvas.getByText(/It can freeze it, but not take it back/)).toBeVisible(); },
};
