import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";
import { quietActions, sixteenContacts, skyContacts } from "../../../.storybook/contacts.ts";
import { view } from "../../../.storybook/frames.tsx";
import { emptyPeople, somePeople } from "../../../.storybook/people.ts";
import { List } from "./List.tsx";
import { waitsOf } from "./Waiting.tsx";

const meta = {
  title: "Contacts/List",
  component: List,
  parameters: { ...view({}), docs: { story: { inline: false, iframeHeight: 640 }, description: { component:
    "Everything the contacts sky holds, in plain rows, with what waits for you and the corners kept out of sight." } } },
  decorators: [(Story) => <div className="contacts" data-list=""><Story /></div>],
  args: {
    data: somePeople, contacts: skyContacts, waits: waitsOf(somePeople), busy: false, actions: quietActions(),
    lastOf: (p) => somePeople.chats.find((c) => c.chatId === p.chatId)?.lastMessage?.text ?? null, onOpen: fn(), onClose: fn(),
  },
  argTypes: { actions: { control: false }, data: { control: false }, waits: { control: false } },
} satisfies Meta<typeof List>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const FindsAContactByUsername: Story = {
  name: "Finds a contact by username",
  play: async ({ args, canvas, userEvent }) => {
    const find = canvas.getByRole("searchbox", { name: "Find in the list" });
    await expect(find).toHaveFocus();
    await userEvent.type(find, "@ravi");
    await expect(canvas.queryByText("Mei Example")).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: /Ravi Example/ }));
    await expect(args.onOpen).toHaveBeenCalled();
  },
};
export const Corners: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("Blocked"));
    await waitFor(() => expect(canvas.getByRole("button", { name: /^Unblock/ })).toBeVisible());
  },
};
export const NoMatch: Story = { play: async ({ canvas, userEvent }) => { await userEvent.type(canvas.getByRole("searchbox"), "zzz"); await waitFor(() => expect(canvas.getByText("No contact by that name")).toBeVisible()); } };
export const Empty: Story = { args: { data: emptyPeople, contacts: [], waits: [] } };
export const Sixteen: Story = { args: { contacts: sixteenContacts } };
export const Phone: Story = { ...Sixteen, globals: { viewport: { value: "phone", isRotated: false } } };
