import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn } from "storybook/test";
import { sixteenContacts, skyContacts } from "../../../.storybook/contacts.ts";
import { view } from "../../../.storybook/frames.tsx";
import { somePeople } from "../../../.storybook/people.ts";
import { ADA } from "../../../.storybook/example.ts";
import { Sky } from "./Sky.tsx";

const meta = {
  title: "Contacts/Sky",
  component: Sky,
  parameters: { ...view({}), docs: { story: { inline: false, iframeHeight: 640 }, description: { component:
    "You as the orb, each contact a star, shared groups as constellations, requests as comets. Every one is a button; it is not a chart." } } },
  decorators: [(Story) => <div className="contacts"><Story /></div>],
  args: {
    me: ADA, contacts: skyContacts, requests: somePeople.incoming.map((r) => r.person), asked: somePeople.outgoing.map((r) => r.person),
    waiting: false, ready: true, open: null, adding: null, found: null, covered: false, hits: null, match: null, group: null,
    handle: null, onOpen: fn(), onRequest: fn(), onAsked: fn(), onGroup: fn(), onBlank: fn(),
  },
  argTypes: { handle: { control: false }, contacts: { control: false }, requests: { control: false }, asked: { control: false }, hits: { control: false } },
} satisfies Meta<typeof Sky>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const OpensStarsRequestsAndGroups: Story = {
  name: "Opens stars, requests and groups",
  play: async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /^Mei Example, 2 unread, @mei/ }));
    await expect(args.onOpen).toHaveBeenCalled();
    await userEvent.click(canvas.getByRole("button", { name: /^Asha Example wants in: @asha is waiting for your answer$/ }));
    await expect(args.onRequest).toHaveBeenCalled();
    await userEvent.click(canvas.getByRole("button", { name: /^Lee Example asked, not answered: @lee$/ }));
    await expect(args.onAsked).toHaveBeenCalled();
    await userEvent.click(canvas.getByRole("button", { name: /constellation/ }));
    await expect(args.onGroup).toHaveBeenCalled();
  },
};
export const Alone: Story = { args: { contacts: [], requests: [], asked: [] } };
export const Sixteen: Story = { args: { contacts: sixteenContacts } };
export const Searching: Story = { args: { hits: new Set([skyContacts[1]!.userId]), match: skyContacts[1]!.userId } };
export const Phone: Story = { ...Sixteen, globals: { viewport: { value: "phone", isRotated: false } } };
