import type { Meta, StoryObj } from "@storybook/react-vite";
import { never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { WatchNotices } from "./WatchNotices.tsx";

const HEALTH = /\/healthz$/;
const base = { status: "OK", checks: { database: "UP", rpc: "UP", temporal: "UP" } };
const chain = "Sync cannot check the test network since 26 Dec 2026, 09:00 UTC. Warnings about group money may be late. This says nothing about the money itself.";
const agent = "The lending agent has not finished a round since 26 Dec 2026, 08:55 UTC. Until it does, it lends nothing and brings nothing back. Anyone can still leave with their share.";

const meta = {
  title: "Groups/WatchNotices",
  component: WatchNotices,
  parameters: {
    ...view({ replies: [ok(HEALTH, { ...base, watch: { state: "ON", notices: [{ kind: "CANNOT_CHECK", since: "2026-12-26T09:00:00.000Z", words: chain }] } })] }),
    docs: { description: { component: "Notices about Sync itself from healthz, shown as plain system lines. Shows nothing while off or unreadable." } },
  },
} satisfies Meta<typeof WatchNotices>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ChainCannotBeChecked: Story = {};
export const MultipleNotices: Story = {
  parameters: view({
    replies: [ok(HEALTH, {
      ...base,
      watch: {
        state: "ON",
        notices: [
          { kind: "CANNOT_CHECK", since: "2026-12-26T09:00:00.000Z", words: chain },
          { kind: "SERVICE_STOPPED", since: "2026-12-26T08:55:00.000Z", words: agent },
        ],
      },
    })],
  }),
};
export const WatchStale: Story = {
  parameters: view({ replies: [ok(HEALTH, { ...base, watch: { state: "STALE", notices: [] } })] }),
};
export const Off: Story = {
  parameters: view({ replies: [ok(HEALTH, { ...base, watch: { state: "OFF", notices: [] } })] }),
};
export const Reading: Story = { parameters: view({ replies: [never(HEALTH)] }) };
export const NotRead: Story = { parameters: view({ replies: [refused(HEALTH, "INTERNAL", 500)] }) };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
