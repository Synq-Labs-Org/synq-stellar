import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { ago, ok, RAVI, refused, uuid } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { peopleLive } from "../../.storybook/people.ts";
import { asked } from "../../.storybook/world.ts";
import { Notices } from "./Requests.tsx";

const LIST = /\/payment-notices$/;
const READ = /\/payment-notices\/[^/]+\/read$/;
const notices = (["RECEIVED", "PAID", "DECLINED", "CANCELLED", "EXPIRED", "ATTENTION"] as const).map((kind, i) =>
  ({ id: uuid(String(i + 1)), kind, requestId: uuid("b"), personId: RAVI, createdAt: ago(10 * (i + 1)), read: false }));
const list = ok(LIST, { notices, unread: notices.length });

const meta = {
  title: "Wallet and payments/Notices",
  component: Notices,
  parameters: { world: { replies: [list, ok(READ, { ok: true })] }, docs: { description: { component: "What is new about requests, at the top of the wallet. It draws nothing when there is nothing unread." } } },
  decorators: [width(520)],
  args: { people: peopleLive() },
  argTypes: { people: { control: false } },
} satisfies Meta<typeof Notices>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const MarksANoticeRead: Story = {
  name: "Marks a notice read",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click((await canvas.findAllByRole("button", { name: /^Mark read/ }))[0]!);
    await waitFor(() => expect(asked.filter((a) => READ.test(a.path))).toHaveLength(1));
  },
};
export const MarkingRefused: Story = {
  parameters: { world: { replies: [list, refused(READ, "INTERNAL", 500)] } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click((await canvas.findAllByRole("button", { name: /^Mark read/ }))[0]!);
    await waitFor(async () => expect(await canvas.findByRole("alert")).toBeVisible());
  },
};
export const NothingNew: Story = { parameters: { world: { replies: [ok(LIST, { notices: [], unread: 0 })] } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
