// @vitest-environment jsdom
/** Places a browser run on testnet found the app misleading a member. FIXTURE answers: nothing here reads a chain. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@sync-stellar/schemas";
import { clearOperations, track } from "../src/lib/operations.ts";
import { ApiFailure } from "../src/lib/api.ts";
import { Failure } from "../src/ui/components.tsx";
import { Activity, Execution } from "../src/views/Activity.tsx";
import { Funding } from "../src/views/Funding.tsx";
import { Withdrawals } from "../src/views/Withdrawals.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { contract, GROUP, HASH, json, OTHER, TX } from "./helpers.ts";

afterEach(() => { cleanup(); clearOperations(); localStorage.clear(); vi.unstubAllGlobals(); });

const USER = "44444444-4444-4444-8444-444444444444";
const EXECUTION = "55555555-5555-4555-8555-555555555555";
const SECOND = "66666666-6666-4666-8666-666666666666";
const tx = (seq: string, executionId: string, state: string, finality: string, extra: Record<string, unknown> = {}) =>
  chatEventFor(seq, { executionId, transaction: TX, txHash: TX, state, finality, ledger: null, ...extra }, "TX_STATE");
const activity = (events: ChatEvent[]) => render(<Activity groupId={GROUP} names={() => "Ada"} events={events} />);
const text = (): string => document.body.textContent!;
const count = (part: string): number => text().split(part).length - 1;
/** Opens every line of the story, where its state, reference and transaction stand. */
const openAll = (): void => { for (const row of document.querySelectorAll('button[aria-expanded="false"]')) fireEvent.click(row); };
const tags = (): string[] => [...document.querySelectorAll("[data-status]")].map((e) => e.getAttribute("data-status")!);

describe("activity", () => {
  it("shows one row per transaction, in its latest state and named by what it was", () => {
    activity([
      tx("1", EXECUTION, "PROPOSED", "PENDING", { action: "DEPOSIT" }),
      tx("2", EXECUTION, "SIGNED_PERSISTED", "PENDING", { action: "DEPOSIT" }),
      tx("3", SECOND, "SUBMITTED", "PENDING", { action: "AGENT_EXECUTE" }),
      tx("4", EXECUTION, "CONFIRMED", "CONFIRMED", { action: "DEPOSIT" }),
    ]);
    expect(tags()).toEqual(["confirmed", "submitted"]);
    expect(count("Money was added")).toBe(1);
    expect(count("Adding money")).toBe(0);
    expect(count("The agent’s move")).toBe(1);
    expect(text()).not.toContain("changed state");
  });

  it("never hides a failed or unknown transaction, and does not guess what one was", () => {
    activity([
      tx("1", EXECUTION, "UNKNOWN", "UNKNOWN"),
      tx("2", SECOND, "SUBMITTED", "PENDING", { action: "SOMETHING_NEW" }),
      tx("3", SECOND, "FAILED", "FAILED", { action: "SOMETHING_NEW" }),
    ]);
    expect(tags()).toEqual(["failed", "unknown"]);
    expect(count("Transaction")).toBe(2);
    expect(text()).not.toContain("SOMETHING_NEW");
  });

  it("does not list a transaction signed in this tab a second time", () => {
    track({ operationId: "op", groupId: GROUP, kind: "DEPOSIT", subject: null, executionId: EXECUTION, at: new Date().toISOString(),
      transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX } });
    activity([tx("1", EXECUTION, "CONFIRMED", "CONFIRMED")]);
    expect(tags()).toEqual(["confirmed"]);
    expect(count("Money was added")).toBe(1);
    openAll();
    expect(text()).toContain("Included in a ledger. Signed from this tab.");
  });

  it("says nothing was sent through only for an expiry the ledger proved", () => {
    activity([tx("1", EXECUTION, "FAILED", "FAILED", { action: "AGENT_EXECUTE", expired: true })]);
    openAll();
    expect(text()).toContain("Nothing was sent through and no money moved.");
    expect(text()).not.toContain("Failed on the network");
    cleanup();
    activity([tx("1", EXECUTION, "FAILED", "FAILED", { action: "AGENT_EXECUTE" })]);
    openAll();
    expect(text()).toContain("Failed on the network");
    expect(text()).not.toContain("no money moved");
  });

  it.each([
    ["EXPIRED_NOT_INCLUDED", "FAILED", "FAILED", true],
    ["EXPIRED_UNSENT", "FAILED", "FAILED", true],
    ["EXPIRED_NONCE_UNUSED", "FAILED", "FAILED", true],
    ["SUBMIT_REJECTED", "FAILED", "FAILED", false],
    ["RETENTION_GAP", "UNKNOWN", "UNKNOWN", false],
  ])("reads an execution ended by %s truthfully", async (denialCode, state, finality, expired) => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ executionId: EXECUTION, groupId: GROUP, kind: "AGENT_EXECUTE",
      transaction: { finality, state, txHash: TX }, denialCode, effect: null, updatedAt: "2026-12-23T10:00:00.000Z" })));
    render(<Execution id={EXECUTION} title="Agent move" />);
    await screen.findByText("Agent move");
    await vi.waitFor(() => expect(tags()).toHaveLength(1));
    expect(text().includes("Nothing was sent through and no money moved.")).toBe(expired);
    // The code is shown only where the send failed for another reason, never as a refusal of an unfinished row.
    expect(text().includes("Refused")).toBe(finality === "FAILED" && !expired);
  });
});

describe("a withdrawal request signed in this tab", () => {
  const redemption = { requestId: "7", memberId: USER, mine: true, state: "PAID", reason: null, estimatedAtoms: null, setAsideAtoms: null, unwindFrom: null, payoutAtoms: "100000000",
    txHash: HASH, deadline: "2026-12-30T10:00:00.000Z", updatedAt: "2026-12-23T10:00:00.000Z" };
  /** The request id is what `request_redeem` returned, as base64 XDR of a u64. */
  const show = (returnValue: string) => {
    track({ operationId: "op", groupId: GROUP, kind: "REDEEM_REQUEST", subject: null, executionId: EXECUTION, at: new Date().toISOString(),
      transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/executions/")
      ? json({ executionId: EXECUTION, groupId: GROUP, kind: "SPONSORED", transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 5 },
        denialCode: null, effect: { ledger: 5, returnValue }, updatedAt: "2026-12-23T10:00:00.000Z" })
      : json({ redemptions: [redemption] })));
    render(<Withdrawals groupId={GROUP} vault={null} loading revision="0" onChanged={() => {}} />);
  };

  it("is not shown as requested beside the same request shown as paid", async () => {
    show("AAAABQAAAAAAAAAH");
    await screen.findByText("Paid");
    await vi.waitFor(() => expect(screen.queryByText("Requested")).toBeNull());
  });

  it("stays while the vault shows only another request", async () => {
    show("AAAABQAAAAAAAAAI");
    await screen.findByText("Paid");
    expect(await screen.findByText(/It appears here/)).toBeTruthy();
  });
});

describe("a sponsor refusal", () => {
  const said = (code: string): string => {
    cleanup();
    render(<Failure error={new ApiFailure(code, 400)} what="Signing" />);
    return text();
  };
  it("words a used-up quota and a call over the fee ceiling differently", () => {
    expect(said("QUOTA_EXCEEDED")).toContain("quota is used up");
    const ceiling = said("FEE_CEILING_EXCEEDED");
    expect(ceiling).toContain("more than the sponsor pays for one call");
    expect(ceiling).not.toContain("used up");
  });
});

describe("a deposit opened by its id in another browser", () => {
  const intent = { intentId: HASH, groupId: GROUP, route: "NATIVE", receiver: contract("A"), muxId: null, expectedAtoms: "100000000", minSharesAtoms: "99000000",
    feeAtoms: null, mandateHash: HASH, expiresAt: "2099-01-01T00:00:00.000Z", member: contract("E"), expectedSharesAtoms: "100000000" };
  const open = (terms: unknown) => {
    localStorage.setItem(`sync.intents.${USER}.${GROUP}`, JSON.stringify([{ intentId: HASH, intent: null }]));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("capabilities") ? json({ capabilities: [] })
      : json({ intentId: HASH, groupId: GROUP, route: "NATIVE", flags: [], sourceTxHash: null, destinationTxHash: null, updatedAt: "2026-12-23T10:00:00.000Z",
        funded: false, state: "CREATED", ...(terms ? { intent: terms } : {}) })));
    render(<Funding groupId={GROUP} me={USER} />);
  };

  it("shows the terms the server holds and offers to sign them", async () => {
    open(intent);
    expect(await screen.findByRole("button", { name: "Review and sign the deposit" })).toBeTruthy();
    expect(screen.getByText("10 USDC (100000000 atoms)")).toBeTruthy();
    expect(screen.getByText(/Do not send money straight to this address\. It is not counted for anyone and cannot be had back\./)).toBeTruthy();
  });

  it("says why it cannot be signed when the terms cannot be read", async () => {
    open(null);
    expect(await screen.findByText(/cannot be signed here right now/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Review and/ })).toBeNull();
  });

  it("offers nothing for a deposit of another group", async () => {
    open({ ...intent, groupId: OTHER });
    expect(await screen.findByText(/belongs to another group/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Review and/ })).toBeNull();
  });
});
