import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor } from "storybook/test";
import { clearOperations, track } from "../lib/operations.ts";
import { chatEventFor } from "../../test/app-fixtures.ts";
import { GROUP, TX, ok, refused, uuid } from "../../.storybook/example.ts";
import { page } from "../../.storybook/frames.tsx";
import { ASSET_IDS } from "../lib/requests.ts";
import { Activity } from "./Activity.tsx";

const events = [
  chatEventFor("1", { role: "CREATOR" }, "MEMBER_JOINED"),
  chatEventFor("2", { role: "MEMBER" }, "MEMBER_JOINED"),
  chatEventFor("3", {}, "PREFERENCES_CONFIRMED"),
  chatEventFor("4", { executionId: uuid("5"), transaction: TX, txHash: TX, state: "CONFIRMED", finality: "CONFIRMED", action: "DEPOSIT", ledger: 900 }, "TX_STATE"),
];

const meta = {
  title: "Groups/Activity",
  component: Activity,
  args: { groupId: GROUP, events, names: () => "Ada Example", stream: "live" },
  argTypes: { events: { control: false }, names: { control: false }, stream: { control: "inline-radio", options: ["live", "connecting", "reconnecting"] } },
  parameters: { world: { replies: [ok(/\/executions\/[^/]+$/, {
    executionId: uuid("5"), groupId: GROUP, kind: "DEPOSIT", transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 900 }, denialCode: null, effect: null, updatedAt: "2026-12-23T10:00:00.000Z",
  })] }, docs: { description: { component: "What happened in a group, by day, and what was signed from this tab. “Confirmed” only for what the ledger shows." } } },
  decorators: [page("groups")],
} satisfies Meta<typeof Activity>;

export default meta;
type Story = StoryObj<typeof meta>;

const FOUND = {
  executionId: uuid("8"), groupId: GROUP, kind: "DEPOSIT", transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 9 },
  denialCode: null, effect: null, updatedAt: "2026-12-30T10:00:00.000Z",
};

export const Default: Story = {};
export const Opened: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Money was added/ }));
    await expect(canvas.getByText("Included in a ledger")).toBeVisible();
  },
};
const tx = (seq: string, state: string, finality: string, action: string, more: object = {}) =>
  chatEventFor(seq, { executionId: uuid(seq), transaction: TX, txHash: TX, state, finality, action, ledger: null, ...more }, "TX_STATE");
export const EveryState: Story = {
  args: { events: [
    tx("1", "CONFIRMED", "CONFIRMED", "DEPOSIT"), tx("2", "SUBMITTED", "PENDING", "REDEEM_IN_KIND"), tx("3", "UNKNOWN", "UNKNOWN", "MANDATE_APPROVAL"),
    tx("4", "FAILED", "FAILED", "REDEEM_REQUEST"), tx("6", "FAILED", "FAILED", "AGENT_EXECUTE", { expired: true }),
    chatEventFor("7", { expected: "at least 10 USDC", seen: "9 USDC" }, "RISK_ALERT"), chatEventFor("8", { text: "loose words that are never shown" }, "RISK_ALERT"),
  ] },
};
/** Who did it, said only of what happened or is under way, and a line the server wrote itself. */
export const WhoDidIt: Story = {
  args: { events: [
    tx("1", "CONFIRMED", "CONFIRMED", "DEPOSIT", { memberId: uuid("9") }), tx("2", "SUBMITTED", "PENDING", "REDEEM_IN_KIND", { memberId: uuid("9") }),
    tx("3", "FAILED", "FAILED", "DEPOSIT", { memberId: uuid("9") }), tx("4", "UNKNOWN", "UNKNOWN", "PAUSE", { memberId: uuid("9") }),
    { ...chatEventFor("5", { text: "Grace Example left the group", notice: "LEFT", userId: uuid("9") }), actor: "system" },
  ] },
  // The name stands in its own box inside the line, so the line is read as a whole.
  play: async ({ canvas }) => { await expect(canvas.getByText((_, e) => e?.tagName === "SPAN" && e.textContent === "Ada Example added money" && !!e.querySelector(":scope > bdi"))).toBeVisible(); },
};
const usdc = (atoms: string) => ({ assetId: ASSET_IDS.USDC, atoms });
const paid = (seq: string, action: string, moved: string, amounts: object[], ownMoney = true) =>
  tx(seq, "CONFIRMED", "CONFIRMED", action, { amounts, moved, ...(ownMoney ? { memberId: uuid("9"), ownMoney } : { memberId: uuid("9") }) });
/** What the ledger confirmed: one coin, two coins, somebody else's money, the agent, and a line with no figure. */
export const Amounts: Story = {
  args: { events: [
    paid("1", "DEPOSIT", "deposit", [usdc("500000000")]),
    paid("2", "REDEEM_IN_KIND", "take", [usdc("125000000"), { assetId: ASSET_IDS.XLM, atoms: "34000001" }]),
    paid("3", "ASSET_PAY_OUT", "pay_former", [usdc("50000000")], false),
    paid("4", "ASSET_AGENT", "lend", [usdc("1234567890000000")], false),
    tx("5", "CONFIRMED", "CONFIRMED", "DEPOSIT", { memberId: uuid("9") }),
  ] },
  play: async ({ canvas }) => { await expect(canvas.getByText((_, e) => e?.tagName === "SPAN" && e.textContent === "Ada Example added 50\u00a0USDC" && !!e.querySelector(":scope > bdi"))).toBeVisible(); },
};
const failed = (seq: string) => tx(seq, "FAILED", "FAILED", "ASSET_AGENT");
const why = (denialCode: string | null, effect: object | null) => ok(/\/executions\/[^/]+$/, {
  executionId: uuid("5"), groupId: GROUP, kind: "ASSET_AGENT", transaction: { finality: "FAILED", state: "REJECTED", txHash: null }, denialCode, effect, updatedAt: "2026-12-23T10:00:00.000Z",
});
const refusals = [failed("1"), failed("2"), chatEventFor("3", { verdict: "DENY", reasons: ["POOL_NOT_OPEN"] }, "PLAN_DENIED")];
/** What the agent was stopped from doing: no money moved, when, and why. */
export const AgentRefused: Story = {
  args: { events: refusals },
  parameters: { world: { replies: [why("SIMULATION_FAILED", { error: "Error(Contract, #841)" })] } },
  play: async ({ canvas }) => { await expect(await canvas.findByText(/too little would be left ready to withdraw\. Latest of 2 tries\./)).toBeVisible(); },
};
export const AgentRefusedReasonNotKnown: Story = {
  args: { events: refusals },
  parameters: { world: { replies: [why(null, null)] } },
  play: async ({ canvas }) => { await expect(await canvas.findByText(/did not go through\. No money moved\. Latest of 2 tries\./)).toBeVisible(); },
};
export const OnlyPeople: Story = {
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "People" }));
    await expect(canvas.queryByText("Money was added")).toBeNull();
  },
};
/** Signed here, and the server never said whether it was sent. */
export const NoAnswer: Story = {
  args: { events: [] },
  parameters: { world: { replies: [refused(/\/v1\/operations\/[^/]+\/execution$/, "RESOURCE_NOT_FOUND", 404)] } },
  play: async ({ canvas }) => {
    track({ operationId: "story", groupId: GROUP, kind: "DEPOSIT", subject: null, executionId: null, transaction: null, at: new Date().toISOString() });
    await expect(await canvas.findByText(/Do not sign it again/)).toBeVisible();
  },
};
/** The answer was lost, and the server has it confirmed: the line says so by itself, with nothing sent. */
export const NoAnswerThenFound: Story = {
  args: { events: [] },
  parameters: { world: { replies: [ok(/\/v1\/operations\/[^/]+\/execution$/, FOUND), ok(/\/v1\/executions\//, FOUND)] } },
  beforeEach: () => {
    clearOperations();
    track({ operationId: uuid("7"), groupId: GROUP, kind: "DEPOSIT", subject: null, executionId: null, transaction: null, at: new Date().toISOString() });
  },
  play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Included in a ledger", { exact: false })).toBeVisible()); },
};
export const Nothing: Story = { args: { events: [] } };
export const Reading: Story = { args: { events: [], stream: "connecting" }, play: async ({ canvas }) => { await waitFor(() => expect(canvas.getByText("Reading the activity…")).toBeVisible()); } };
export const CannotBeRead: Story = { args: { events: [], stream: "reconnecting" } };
