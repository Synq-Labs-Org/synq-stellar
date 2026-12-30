import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { GROUP, LONG_GROUP } from "../../.storybook/example.ts";
import { Pill } from "./components.tsx";
import { GroupHeader } from "./Shell.tsx";

/** The frame a group's page gives it, with the app's room on both sides. */
const inGroup: Decorator = (Story) => (
  <div className="group-frame" data-view="section"><div className="room-head book-room"><Story /></div></div>
);

const meta = {
  title: "UI/GroupHeader",
  component: GroupHeader,
  decorators: [inGroup],
  parameters: { docs: { description: { component:
    "The top of a group's page: its name and its sections as quiet text. Only for a group; other pages use PageHeading." } } },
  args: { groupId: GROUP, name: "Lisbon trip fund", tab: "chat" },
  argTypes: { tab: { control: "select", options: ["chat", "map", "vault", "funding", "mandate", "preferences", "moves", "strategies", "activity", "members"] }, actions: { control: false } },
} satisfies Meta<typeof GroupHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const MarksTheOpenSection: Story = {
  name: "Marks the open section",
  play: async ({ canvas }) => { await expect(canvas.getByRole("link", { name: "Chat" })).toHaveAttribute("aria-current", "page"); },
};
export const SectionWithinMoney: Story = {
  args: { tab: "funding" },
  play: async ({ canvas }) => { await expect(canvas.getByRole("link", { name: "Money" })).toHaveAttribute("aria-current", "true"); },
};
export const WithActions: Story = { args: { actions: <Pill kind="pri">Add money</Pill> } };
export const LongName: Story = { args: { name: LONG_GROUP } };
export const Phone: Story = { args: { name: LONG_GROUP, tab: "members" }, globals: { viewport: { value: "phone", isRotated: false } } };
