import type { Meta, StoryObj } from "@storybook/react-vite";
import { view as world } from "../../../.storybook/frames.tsx";
import { never, ok, refused } from "../../../.storybook/example.ts";
import { RulesEnding } from "./RulesEnding.tsx";
import { BYTES, GROUP, inForce, NOW, view } from "./decisions-tab/story-data.ts";

const ends = (seconds: number) => ({ parameters: world({ now: NOW, replies: [ok(/\/terms$/, view(inForce("lending40", { expiresAt: new Date(NOW + seconds * 1000).toISOString() })))] }, 200) });

const meta = {
  title: "Groups/Rules ending",
  component: RulesEnding,
  args: { groupId: GROUP, coins: true, events: [] },
  parameters: { docs: { description: { component: "Says that a group's rules are about to end, or have. Words only. Nothing is shown otherwise, or when they cannot be read." } } },
} satisfies Meta<typeof RulesEnding>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Soon: Story = ends(3 * 86_400);
export const Ended: Story = ends(-86_400);
export const FarAway: Story = ends(300 * 86_400);
export const Reading: Story = { parameters: world({ replies: [never(/\/terms$/)] }, 200) };
export const NotReadable: Story = { parameters: world({ replies: [refused(/\/terms$/)] }, 200) };
export const AnotherVault: Story = {
  args: { coins: false, events: [] },
  parameters: world({ now: NOW, replies: [ok(/\/mandates$/, { mandates: [{ id: BYTES.agent, version: 1, state: "ACTIVE", params: { expiresAt: String(Math.floor(NOW / 1000) + 2 * 86_400) } }] })] }, 200),
};
