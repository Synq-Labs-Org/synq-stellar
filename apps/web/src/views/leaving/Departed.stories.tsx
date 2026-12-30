import type { Meta, StoryObj } from "@storybook/react-vite";
import { LONG_GROUP } from "../../../.storybook/example.ts";
import { page } from "../../../.storybook/frames.tsx";
import { Departed } from "./Departed.tsx";
import { depart } from "./departure.ts";
import { GROUP } from "./made-up.ts";

const meta = {
  title: "Leaving/Out of the group",
  component: Departed,
  args: { groupId: GROUP, name: "Lisbon trip fund" },
  parameters: { docs: { description: { component: "What stands where the group's page was." } } },
  decorators: [page("chat")],
} satisfies Meta<typeof Departed>;

export default meta;
type Story = StoryObj<typeof meta>;
const after = (to: "left" | "sending"): Pick<Story, "beforeEach"> => ({ beforeEach: () => { depart(GROUP, to); return () => depart(GROUP, null); } });

export const YouLeft: Story = after("left");
export const YouWereRemoved: Story = {};
export const StillChecking: Story = after("sending");
export const LongName: Story = { ...after("left"), args: { name: LONG_GROUP } };
