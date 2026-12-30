// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrategyConsent } from "../../src/ui/strategies/consent.tsx";
import { AgentActivity } from "../../src/views/strategies/AgentActivity.tsx";
import { activity } from "../../src/views/strategies/GroupStrategies.tsx";
import { ProposedMove } from "../../src/views/strategies/ProposedMove.tsx";
import { Holdings } from "../../src/views/strategies/Holdings.tsx";
import { RecurringBuys } from "../../src/views/strategies/RecurringBuys.tsx";
import { Strategies } from "../../src/views/strategies/Strategies.tsx";
import * as f from "./fixtures.ts";

afterEach(cleanup);
const text = () => document.body.textContent!;

describe("strategy screens", () => {
  it("say each part is unavailable when there is no server route, and show no figure", () => {
    render(<Strategies now={f.NOW} />);
    expect(screen.getAllByText(/is unavailable\./)).toHaveLength(6);
    expect(text()).not.toMatch(/USDC|Example data/);
  });

  it("show loading, a failure with a retry, and each empty state", async () => {
    const retry = vi.fn();
    render(<Strategies now={f.NOW} onRetry={retry}
      holdings={{ state: "loading" }} proposal={{ state: "error", message: "The server did not answer." }}
      schedules={f.ready([])} research={f.ready({ ...f.research, receipts: [] })} runs={f.ready([])} />);
    for (const part of ["Loading strategies…", "No recurring buy is set up.", "Nothing has been bought.", "The agent has not run for this group."]) {
      expect(text()).toContain(part);
    }
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("label example data everywhere and never link a made-up transaction", () => {
    render(<Strategies now={f.NOW} {...f.all} />);
    expect(screen.getAllByText("Example data.")).toHaveLength(5);
    expect(screen.queryByRole("link")).toBeNull();
    for (const label of ["Developer-controlled liquidity", "Developer-run service", "Ran on example data", "Pending", "Unavailable", "Estimate"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(text()).toContain("Quarantined: free text. The content is not used.");
    expect(text()).toContain("The amount stays held.");
    expect(text()).toContain("A proposal, not an action.");
  });

  it("keep fixed and variable apart and count the total once", () => {
    render(<Holdings resource={f.ready(f.holdings)} now={f.NOW} />);
    expect(screen.getByRole("heading", { name: "Fixed to maturity: 100 USDC" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Variable: 50 USDC" })).toBeTruthy();
    // 25 idle + 100 + 50. The 150 exposed to the shared pool is not added again.
    expect(screen.getByText("175 USDC")).toBeTruthy();
    expect(text()).toContain("Rows overlap, so they do not add up to the total.");
    expect(text()).toContain("This app cannot prepare an in-kind exit yet.");
  });

  it("with no price, give no total, block normal withdrawal in words and keep the in-kind exit", async () => {
    const leave = vi.fn();
    render(<Holdings resource={f.ready(f.unpriced)} now={f.NOW} onLeaveInKind={leave} />);
    expect(screen.getByText("Price unavailable")).toBeTruthy();
    expect(screen.getByText("Group total").nextSibling!.textContent).toBe("Not available");
    expect(text()).toContain("Normal withdrawals are blocked");
    expect(text()).toContain("You can still leave in kind.");
    await userEvent.click(screen.getByRole("button", { name: "Review an in-kind exit" }));
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it("show a purchase as pending until it has a result", () => {
    render(<RecurringBuys resource={{ state: "ready", origin: "TESTNET", readAt: null, data: f.schedules }} />);
    const card = screen.getByRole("article", { name: "Recurring buy of XLM" });
    expect(within(card).getByText("Pending")).toBeTruthy();
    expect(within(card).getAllByRole("link")).toHaveLength(1);
  });
});

describe("mandate approval wording", () => {
  const known = new Map([[f.contract("L"), { kind: "LENDING", name: "Blend" }], [f.contract("A"), { kind: "STRATEGY", name: "Spectra" }]] as const);

  it("says in plain words that an exit may pay the strategy's tokens", () => {
    render(<StrategyConsent pools={[f.contract("L"), f.contract("A")]} kinds={known} />);
    expect(text()).toContain("you may be paid the strategy's own tokens instead of USDC");
    expect(text()).toContain("normal withdrawals are blocked. Leaving in kind stays open.");
  });

  it("warns when a contract is not known, and stays quiet for lending only", () => {
    render(<StrategyConsent pools={[f.contract("Z")]} kinds={known} />);
    expect(text()).toContain("It is not known whether one contract here is a strategy.");
    cleanup();
    const { container } = render(<StrategyConsent pools={[f.contract("L")]} kinds={known} />);
    expect(container.textContent).toBe("");
  });
});

describe("a run that chose to do nothing", () => {
  const stored = (reasons: string[]) => activity({
    evidence: "TESTNET_READ", runId: "r", groupId: "g", createdAt: "2026-01-01T00:00:00.000Z", planner: "rules", verdict: "HOLD",
    reasons, summary: "", executionId: null, record: {},
  });

  it("says why in plain words, and says so when no reason was stored", () => {
    render(<AgentActivity resource={f.ready([stored(["MANDATE_PAUSED", "NO_IDLE_ABOVE_LIQUID_MINIMUM"])])} />);
    expect(text()).toContain("Reasons: The mandate is paused; No idle cash above the liquid minimum.");
    cleanup();
    render(<AgentActivity resource={f.ready([stored([])])} />);
    expect(text()).toContain("No reason was recorded for this run.");
  });
});

describe("a queued move from the server", () => {
  it("shows a strategy's contract short and keeps the whole name on hover", () => {
    const strategy = `Blend lending pool C${"A".repeat(50)}BCDEF`;
    render(<ProposedMove resource={f.ready({ reasons: [], moves: [{ action: "SUPPLY", strategy, amountAtoms: "10000000", developerLiquidity: false }] })} />);
    const name = screen.getByTitle(strategy);
    expect(name.textContent).toBe("Blend lending pool CAAAAA…ABCDEF");
  });

  it("is not shown as done, and shows no estimate that was never computed", () => {
    render(<ProposedMove resource={f.ready({ queued: "SUBMITTED", reasons: [], moves: [{ action: "SUPPLY", strategy: "Blend lending pool", amountAtoms: "10000000", developerLiquidity: false }] })} />);
    expect(text()).toContain("not confirmed yet (submitted)");
    expect(text()).toContain("No yield or stress estimate was computed for this move.");
    expect(screen.queryByRole("table")).toBeNull();
  });
});
