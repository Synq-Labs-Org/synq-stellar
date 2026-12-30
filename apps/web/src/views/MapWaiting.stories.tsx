import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { GROUP } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { Waiting } from "./Map.tsx";
import "../styles/orbit.css";

const items = [
  { key: "a", title: "Mandate version 3 is open for approval", text: "Read every term before you approve.", section: "mandate", action: "Review the mandate" },
  { key: "b", title: "Withdrawal 2 needs your permission", text: "It is not paid yet.", section: "vault", action: "Review the withdrawal" },
];
const meta = {
  title: "Groups/Waiting",
  component: Waiting,
  args: { groupId: GROUP, items },
  parameters: { docs: { description: { component: "What waits for this member: the first as a row, the rest behind “more”. Each opens the place where it is read and signed; nothing is signed here." } } },
  decorators: [width(720)],
} satisfies Meta<typeof Waiting>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShowsWhatElseIsWaiting: Story = {
  name: "Shows what else is waiting",
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByText("1 more waiting for you"));
    await waitFor(() => expect(canvas.getByRole("link", { name: "Review the withdrawal" })).toBeVisible());
  },
};
export const One: Story = { args: { items: items.slice(0, 1) } };
export const Nothing: Story = { args: { items: [] } };
