import type { Meta, StoryObj } from "@storybook/react-vite";
import { EVERYTHING, GROUP, never, ok, refused } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { Moves } from "./Moves.tsx";
import "../styles/strategies.css";

const PATH = /\/proposal$/;
const meta = {
  title: "Groups/Moves",
  component: Moves,
  args: { groupId: GROUP, revision: "1" },
  parameters: { world: { replies: [ok(PATH, { proposal: null })] }, docs: { description: { component: "The move the planner suggests, under Decisions. Nothing moves from here." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Moves>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(PATH, "INTERNAL", 500)] } } };
export const NotOnThisServer: Story = { parameters: { world: { replies: [refused(PATH)] } } };
