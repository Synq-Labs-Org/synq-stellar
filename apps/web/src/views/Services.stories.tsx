import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { never, ok, refused } from "../../.storybook/example.ts";
import { view } from "../../.storybook/frames.tsx";
import { asked } from "../../.storybook/world.ts";
import { Services } from "./Services.tsx";

const LIST = /\/v1\/capabilities$/;
const HEALTH = /\/healthz$/;
const up = { status: "OK", checks: { database: "UP", rpc: "UP", temporal: "UP" } };
const world = { replies: [ok(LIST, { capabilities: [{ capability: "funding.cctp", status: "ENABLED" }, { capability: "recurring_buys", status: "BLOCKED_PROVIDER" }] }), ok(HEALTH, up)] };

const meta = {
  title: "Sign-in and account/Services",
  component: Services,
  parameters: { ...view(world), docs: { story: { inline: false, iframeHeight: 640 }, description: { component: "What this server can do right now, and whether what it depends on answers." } } },
} satisfies Meta<typeof Services>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ChecksTheServicesAgain: Story = {
  name: "Checks the services again",
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText("All up");
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(asked.filter((a) => HEALTH.test(a.path))).toHaveLength(2));
  },
};
export const Degraded: Story = { parameters: { world: { replies: [world.replies[0]!, ok(HEALTH, { status: "DEGRADED", checks: { database: "UP", rpc: "DOWN", temporal: "NOT_CONFIGURED" } })] } } };
export const Reading: Story = { parameters: { world: { replies: [never(LIST), never(HEALTH)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(LIST, "INTERNAL", 500), refused(HEALTH, "INTERNAL", 500)] } } };
export const Phone: Story = { globals: { viewport: { value: "phone", isRotated: false } } };
