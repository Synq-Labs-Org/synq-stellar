import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { EVERYTHING, GROUP, never, ok, refused, TX, uuid } from "../../.storybook/example.ts";
import { width } from "../../.storybook/frames.tsx";
import { Execution } from "./Activity.tsx";

const PATH = /\/executions\/[^/]+$/;
const record = (transaction: object, denialCode: string | null = null) => ({ replies: [ok(PATH, {
  executionId: uuid("5"), groupId: GROUP, kind: "DEPOSIT", transaction, denialCode, effect: null, updatedAt: "2026-12-23T10:00:00.000Z",
})] });

const meta = {
  title: "Groups/Execution",
  component: Execution,
  args: { id: uuid("5"), title: "Deposit" },
  argTypes: { onUpdate: { control: false } },
  parameters: { world: record({ finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 900 }), docs: { description: { component: "The server's record of one execution, asked about until it has a final state. An unknown result is never shown as failed." } } },
  decorators: [width(560)],
} satisfies Meta<typeof Execution>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Sent: Story = { parameters: { world: record({ finality: "PENDING", state: "SUBMITTED", txHash: TX }) } };
export const NotKnown: Story = { parameters: { world: record({ finality: "UNKNOWN", state: "UNKNOWN", txHash: TX }) } };
export const Refused: Story = {
  parameters: { world: record({ finality: "FAILED", state: "REJECTED", txHash: null }, "SPEND_LIMIT") },
  play: async ({ canvas }) => { await waitFor(async () => expect(await canvas.findByText("SPEND_LIMIT")).toBeVisible()); },
};
export const Reading: Story = { parameters: { world: { replies: [never(EVERYTHING)] } } };
export const NotRead: Story = { parameters: { world: { replies: [refused(PATH, "INTERNAL", 500)] } } };
