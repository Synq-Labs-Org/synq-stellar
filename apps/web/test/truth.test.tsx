// @vitest-environment jsdom
/** What the screens show after a reload or a replay, while money is pending, and as proof of it. */
import { readFileSync } from "node:fs";
import { act, cleanup, render, screen, fireEvent } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@sync-stellar/schemas";
import { chatEventFor } from "./app-fixtures.ts";
import type { openEventStream, StreamHandlers } from "../src/lib/stream.ts";
import { Activity } from "../src/views/Activity.tsx";
import { Chat } from "../src/views/Chat.tsx";
import { Funding } from "../src/views/Funding.tsx";
import { GroupView } from "../src/views/Group.tsx";
import { Services } from "../src/views/Services.tsx";
import { contract, GROUP, HASH, json, refusal, TX } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const USER = "44444444-4444-4444-8444-444444444444";
const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";
const links = (): string[] => screen.queryAllByRole("link").map((a) => a.getAttribute("href")!).filter((h) => h.startsWith("http"));
const count = (text: string): number => document.body.textContent!.split(text).length - 1;
const credited = (seq: string) => chatEventFor(seq, { intentId: HASH, memberId: USER, amountAtoms: "100000000", shares: "1", txHash: TX }, "SHARES_CREDITED");
const txState = (seq: string, state: string, finality: string, txHash: string | null) =>
  chatEventFor(seq, { executionId: "55555555-5555-4555-8555-555555555555", transaction: txHash, txHash, state, finality, ledger: null }, "TX_STATE");

describe("P14-T04 chat state on screen", () => {
  it("P14-T04 shows each message and money card once and in order, however the stream repeats them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({
      group: { id: GROUP, chainGroupId: HASH, name: "Fund", createdBy: USER },
      members: [{ userId: USER, displayName: "Ada", role: "CREATOR", smartAccount: null }],
    })));
    const history: ChatEvent[] = [chatEventFor("1", { text: "first message" }), credited("2"), chatEventFor("3", { text: "last message" })];
    const order = () => ["first message", "added 10 USDC", "last message"].map((t) => document.body.textContent!.indexOf(t));
    // Twice: the second render is a reload, with the replay delivered in another order.
    for (const replay of [[0, 1, 2, 1, 2], [2, 0, 1, 0, 2]]) {
      let handlers: StreamHandlers | null = null;
      const open: typeof openEventStream = (_id, h) => { handlers = h; return () => {}; };
      render(<GroupView groupId={GROUP} tab="chat" me={USER} onAccessLost={() => {}} open={open} />);
      await screen.findByText("Fund");
      act(() => { for (const i of replay) handlers!.onEvent(history[i]!); });
      for (const text of ["first message", "added 10 USDC", "last message"]) expect(count(text)).toBe(1);
      expect(order()).toEqual([...order()].sort((a, b) => a - b));
      expect(order()).not.toContain(-1);
      cleanup();
    }
  });
});

describe("P14-T06 receipts and pending states on screen", () => {
  it("P14-T06 links a chat receipt to exactly its transaction hash, and links nothing before there is one", () => {
    render(<Chat groupId={GROUP} names={() => "Ada"} me="me" onPosted={() => {}} events={[
      chatEventFor("1", { intentId: HASH, memberId: USER, state: "SOURCE_CONFIRMED", amountAtoms: "100000000" }, "FUNDING_STATE"),
      chatEventFor("2", { requestId: "1", memberId: USER, state: "REQUESTED" }, "REDEEM_STATE"),
    ]} />);
    expect(screen.getByText(/It is not in the group yet/)).toBeTruthy();
    expect(screen.getByText(/Nothing is paid yet/)).toBeTruthy();
    expect(links()).toEqual([]);
    cleanup();
    render(<Chat groupId={GROUP} names={() => "Ada"} me="me" onPosted={() => {}} events={[credited("1")]} />);
    expect(links()).toEqual([EXPLORER + TX]);
  });

  it("P14-T06 shows a sent transaction as submitted and not as confirmed, and an unsent one without a link", () => {
    render(<Activity groupId={GROUP} names={() => "Ada"} events={[txState("1", "SUBMITTED", "PENDING", TX)]} />);
    expect(screen.getByText("Submitted")).toBeTruthy();
    expect(screen.queryByText("Confirmed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Submitted/ }));
    expect(links()).toEqual([EXPLORER + TX]);
    cleanup();
    render(<Activity groupId={GROUP} names={() => "Ada"} events={[txState("1", "SIMULATED", "PENDING", null)]} />);
    expect(screen.getByText("Pending")).toBeTruthy();
    expect(screen.queryByText("Confirmed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Pending/ }));
    expect(links()).toEqual([]);
  });

  it("P14-T06 shows the example rate on the strategies tab with the labels the server gave, and what is missing as unavailable", async () => {
    const rate = (developerLiquidity: boolean, evidence: string) => ({
      id: "blend-usdc", pool: contract("F"), evidence, developerLiquidity, quality: "OK", type: "APR", rateWad: "80000000000000000", ledger: 7,
      observedAt: "2026-12-23T10:00:00.000Z",
    });
    const serve = (rates: unknown[]) => vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("/market") ? json({ groupId: GROUP, snapshotId: HASH, quality: "OK", ageSeconds: 1, observations: [], rates })
        : url.endsWith("/agent/runs") || url.endsWith("/strategies") ? refusal("CAPABILITY_UNAVAILABLE", 503)
          : url.endsWith("/proposal") ? json({ proposal: null })
          : json({ group: { id: GROUP, chainGroupId: HASH, name: "Fund", createdBy: USER }, members: [] })));
    const open: typeof openEventStream = () => () => {};
    serve([rate(true, "LOCAL_UNIT")]);
    render(<GroupView groupId={GROUP} tab="strategies" me={USER} onAccessLost={() => {}} open={open} />);
    expect(await screen.findByText("8% APR")).toBeTruthy();
    expect(screen.getByText("Example data")).toBeTruthy();
    expect(screen.getByText("Developer-controlled liquidity")).toBeTruthy();
    for (const part of ["Strategies", "Agent activity", "Paid research"]) expect(count(`${part} is unavailable.`)).toBe(1);
    cleanup();
    cleanup();
    // A recorded agent run carries its own class too.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/agent/runs")
      ? json({ runs: [{ runId: USER, groupId: GROUP, createdAt: "2026-12-23T10:00:00.000Z", planner: "rules", verdict: "HOLD", reasons: [], summary: "hold",
        executionId: null, record: { planner: { kind: "DETERMINISTIC_RULES" } }, evidence: "LOCAL_UNIT" }] })
      : refusal("CAPABILITY_UNAVAILABLE", 503)));
    render(<GroupView groupId={GROUP} tab="strategies" me={USER} onAccessLost={() => {}} open={open} />);
    expect(await screen.findByText("Ran on example data")).toBeTruthy();
    cleanup();
    // The labels follow the server: an official testnet read carries neither.
    serve([rate(false, "TESTNET_READ")]);
    render(<GroupView groupId={GROUP} tab="strategies" me={USER} onAccessLost={() => {}} open={open} />);
    expect(await screen.findByText("Read from testnet")).toBeTruthy();
    expect(screen.queryByText("Example data")).toBeNull();
    expect(screen.queryByText("Developer-controlled liquidity")).toBeNull();
  });

  it("shows what the supervisor decided in a run recorded on testnet, and no move once the kernel denied it", async () => {
    const { run } = JSON.parse(readFileSync(`${import.meta.dirname}/../../../tests/fixtures/recorded/full-app-record.json`, "utf8")) as { run: { id: string; record: { planner: { label: string } } } };
    const serve = (verdict: string, reasons: string[]) => vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/agent/runs")
      ? json({ runs: [{ runId: run.id, groupId: GROUP, createdAt: "2026-12-23T10:00:00.000Z", planner: run.record.planner.label, verdict, reasons, summary: "", executionId: null, record: run.record, evidence: "TESTNET_READ" }] })
      : refusal("CAPABILITY_UNAVAILABLE", 503)));
    const show = () => render(<GroupView groupId={GROUP} tab="strategies" me={USER} onAccessLost={() => {}} open={() => () => {}} />);
    serve("ALLOW", []);
    show();
    expect(await screen.findByText("Proposed a move")).toBeTruthy();
    expect(screen.getByText(/^Supply 100/)).toBeTruthy();
    for (const role of ["Supervisor", "Research", "Risk", "Planner"]) expect(screen.getByText(role)).toBeTruthy();
    expect(screen.getByText("market-snapshot")).toBeTruthy();
    expect(screen.queryByText("Ran on example data")).toBeNull();
    cleanup();
    serve("DENY", ["STALE_ORACLE"]);
    show();
    expect(await screen.findByText("Refused")).toBeTruthy();
    expect(screen.queryByText(/^Supply 100/)).toBeNull();
  });

  it("P14-T06 says on the deposit screen that the bridge provider is blocked", async () => {
    const status = (value: string) => vi.stubGlobal("fetch", vi.fn(async () => json({ capabilities: [{ capability: "funding.cctp", status: value }] })));
    status("BLOCKED_PROVIDER");
    render(<Funding groupId={GROUP} me={USER} />);
    expect(await screen.findByText(/blocked by the provider/)).toBeTruthy();
    cleanup();
    status("ENABLED");
    render(<Funding groupId={GROUP} me={USER} />);
    await act(async () => {});
    expect(screen.queryByText(/blocked by the provider/)).toBeNull();
  });

  it("P14-T06 shows a provider blocker reported by the server by its name", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("capabilities")
      ? json({ capabilities: [{ capability: "funding.cctp", status: "BLOCKED_PROVIDER" }] })
      : json({ status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" } }))));
    render(<Services />);
    await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
    expect(await screen.findByText("BLOCKED_PROVIDER")).toBeTruthy();
    expect(screen.getByText("Unavailable")).toBeTruthy();
  });
});
