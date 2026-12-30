import type { Meta, StoryObj } from "@storybook/react-vite";
import { ADA, EVERYTHING, GROUP, HASH, never, ok, refused } from "../../../.storybook/example.ts";
import { page, view } from "../../../.storybook/frames.tsx";
import type { World } from "../../../.storybook/world.ts";
import { GroupStrategies } from "./GroupStrategies.tsx";

const world: World = { replies: [
  ok(/\/market$/, { groupId: GROUP, snapshotId: HASH, quality: "OK", ageSeconds: 30, observations: [], rates: [] }),
  ok(/\/agent\/runs$/, { runs: [] }),
  ok(/\/proposal$/, { proposal: null }),
  refused(/\/strategies$/, "CAPABILITY_UNAVAILABLE"),
  refused(/\/recurring-buys$/, "CAPABILITY_UNAVAILABLE"),
] };

const meta = {
  title: "Strategies/GroupStrategies",
  component: GroupStrategies,
  args: { groupId: GROUP, me: ADA, revision: "1" },
  parameters: { ...view(world, 1000), docs: { description: { component: "One group's strategy screens, filled from the server. It is a group tab; do not mount it without a group." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof GroupStrategies>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(EVERYTHING, "INTERNAL", 500)] } } };
export const NotOnThisServer: Story = { parameters: { world: { replies: [refused(EVERYTHING, "CAPABILITY_UNAVAILABLE")] } } };
