import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ChatEvent } from "@sync-stellar/schemas";
import { width } from "../../../../.storybook/frames.tsx";
import { LastMoves } from "./LastMoves.tsx";
import "../strategies-tab.css";

const move = (seq: string, finality: "CONFIRMED" | "PENDING" | "FAILED") => ({
  seq, kind: "TX_STATE", occurredAt: "2026-12-24T09:12:00.000Z",
  payload: { action: "ASSET_AGENT", executionId: `7777777${seq}-7777-4777-8777-777777777777`, state: finality === "CONFIRMED" ? "CONFIRMED" : finality === "FAILED" ? "FAILED" : "SUBMITTED", finality, txHash: "55".repeat(32), ...(finality === "CONFIRMED" ? { ledger: 9 } : {}) },
}) as unknown as ChatEvent;

const meta = {
  title: "Strategies/Last moves",
  component: LastMoves,
  args: { events: [move("1", "CONFIRMED"), move("2", "FAILED"), move("3", "PENDING")] },
  parameters: { docs: { description: { component: "The agent's moves the server has sent. No amounts: it sends none." } } },
  decorators: [width(640)],
} satisfies Meta<typeof LastMoves>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Some: Story = {};
export const NoneSent: Story = { args: { events: [] } };
