import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen } from "storybook/test";
import { view, width } from "../../../.storybook/frames.tsx";
import "../../styles/chat.css";
import { Bubble } from "./Bubble.tsx";
import * as made from "./made-up.ts";

const erase = { groupId: made.GROUP, id: made.event.id, seq: "7", onErased: fn() };

const meta = {
  title: "Leaving/Message",
  component: Bubble,
  args: { text: "The hostel code is 4471, don’t share it.", erase },
  render: (args) => (
    <ol className="messages" aria-label="Messages" style={{ paddingTop: 120 }}>
      <li className={args.erase ? "message mine" : "message"}><Bubble {...args} /></li>
    </ol>
  ),
  parameters: { ...view({ replies: [made.assistant(true), made.unread] }, 320), docs: { description: { component: "A message's words, with copy and erase." } } },
  decorators: [width(640)],
} satisfies Meta<typeof Bubble>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Mine: Story = {};
export const MineWithTheMenu: Story = {
  play: async ({ canvas, userEvent }) => {
    canvas.getByText(/hostel code/).focus();
    await userEvent.keyboard("{Enter}");
    await expect(screen.getByRole("menuitem", { name: "Copy" })).toHaveFocus();
  },
};
export const Theirs: Story = { args: { erase: null } };
export const TheirsWithTheMenu: Story = {
  args: { erase: null },
  play: async ({ canvas, userEvent }) => { canvas.getByText(/hostel code/).focus(); await userEvent.keyboard("{Enter}"); },
};
export const Copied: Story = {
  play: async ({ canvas, userEvent }) => {
    canvas.getByText(/hostel code/).focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
  },
};
export const Removed: Story = { args: { text: "Message removed", erased: true, erase: null } };
export const VeryLong: Story = { args: { text: "A very long message about the trip. ".repeat(20) + "x".repeat(200) } };
