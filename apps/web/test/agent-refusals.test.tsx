// @vitest-environment jsdom
/** LOCAL_UNIT. What the agent was stopped from doing is said in the group's Activity: that no money moved, and why. */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentWhy } from "../src/lib/events.ts";
import { Activity } from "../src/views/Activity.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { GROUP, json, refusal, TX } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const uuid = (n: string) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`;
const failed = (seq: string, more: object = {}) =>
  chatEventFor(seq, { executionId: uuid(seq), transaction: TX, txHash: TX, state: "FAILED", finality: "FAILED", action: "ASSET_AGENT", ledger: 900, ...more }, "TX_STATE");
const denied = (seq: string, reasons: string[]) => chatEventFor(seq, { runId: uuid(seq), verdict: "DENY", reasons }, "PLAN_DENIED");
const asked: string[] = [];
function server(record: (id: string) => Response) {
  asked.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => { asked.push(url); return record(url.split("/").at(-1)!); }));
}
const execution = (id: string, denialCode: string | null, effect: object | null = null) => json({
  executionId: id, groupId: GROUP, kind: "ASSET_AGENT", transaction: { finality: "FAILED", state: "REJECTED", txHash: null }, denialCode, effect, updatedAt: "2026-12-23T10:00:00.000Z",
});
const draw = (events: ReturnType<typeof chatEventFor>[]) => render(<Activity groupId={GROUP} events={events} names={() => "Ada"} />);
const titles = () => [...document.querySelectorAll(".line-title, .act-state, li")].map((e) => e.textContent).join(" | ");

describe("a move of the agent that did not happen", () => {
  it("says that a rule stood in the way, that no money moved, and which rule", async () => {
    server((id) => execution(id, "SIMULATION_FAILED", { error: "Error(Contract, #841)" }));
    draw([failed("1")]);
    await waitFor(() => expect(document.body.textContent).toContain(
      "The agent tried something the rules don't allow. No money moved: too little would be left ready to withdraw."));
  });

  it("does not blame the rules for what the ledger refused or what came too late", async () => {
    server((id) => execution(id, "TX_FAILED"));
    draw([failed("1")]);
    await waitFor(() => expect(document.body.textContent).toContain("The agent tried a move that did not go through. No money moved: the ledger refused it."));
  });

  it.each([["nothing recorded says why", () => execution(uuid("1"), null)], ["the record cannot be read", () => refusal("READ_UNAVAILABLE", 503)]])(
    "stands without a reason where %s", async (_name, reply) => {
      server(reply);
      draw([failed("1")]);
      await waitFor(() => expect(asked).toHaveLength(1));
      expect(document.body.textContent).toContain("The agent tried a move that did not go through. No money moved.");
    });

  it("says the same thing of one day once, with how often, and asks only about the latest", async () => {
    server((id) => execution(id, "PAUSED"));
    draw([failed("1"), failed("2"), failed("3"), denied("4", ["POOL_NOT_OPEN"]), denied("5", ["POOL_NOT_OPEN"])]);
    await waitFor(() => expect(document.body.textContent).toContain("No money moved: the rules are paused. Latest of 3 tries."));
    expect(document.body.textContent).toContain("No money moved: the pool is not taking new money. Latest of 2 tries.");
    expect(asked).toEqual([expect.stringContaining(uuid("3"))]);
    expect(titles()).not.toContain("The agent’s move");
  });

  it("says nothing of a refusal where the move is still on its way or went through", () => {
    server(() => refusal("NOT_FOUND", 404));
    draw([failed("1", { state: "CONFIRMED", finality: "CONFIRMED" }), failed("2", { state: "UNKNOWN", finality: "UNKNOWN" })]);
    expect(document.body.textContent).not.toContain("No money moved");
    expect(asked).toEqual([]);
  });

  it("tells an agent that could not work from one that a rule stopped", () => {
    server(() => refusal("NOT_FOUND", 404));
    draw([denied("1", ["PLANNER_FAILED"])]);
    expect(document.body.textContent).toContain("The agent could not make a move. No money moved: the agent could not finish its work.");
  });
});

describe("the reason of a move that did not happen", () => {
  it.each([
    ["SIMULATION_FAILED", { error: "Error(Contract, #1022)" }, true, "the spending limit for this period would be passed"],
    ["SIMULATION_FAILED", { error: "Error(Budget, ExceededLimit)" }, false, "the check before sending did not pass"],
    ["KERNEL_MISMATCH", { reasons: "PAUSED,STALE_ORACLE" }, true, "the rules are paused; a price is out of date"],
    ["TERMS_REPLACED", null, true, "the rules changed while it was being made"],
    ["EXPIRED_UNSENT", null, false, "it was out of time"],
    ["AGENT_OFF", null, false, "the agent is switched off"],
  ])("reads %s", (code, effect, ruled, words) => expect(agentWhy(code, effect)).toEqual({ ruled, words }));

  it("is not made up from a code it does not know", () => {
    expect(agentWhy("SOMETHING_NEW", null)).toBeNull();
    expect(agentWhy(null, null)).toBeNull();
  });
});
