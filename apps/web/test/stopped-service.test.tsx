// @vitest-environment jsdom
/** With a background service stopped, no screen may say that money is on its way. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetWithdrawalDto, Redemption } from "@sync-stellar/schemas";
import { withdrawalView } from "../src/lib/withdrawals.ts";
import { AssetWithdrawals, withdrawalState } from "../src/views/asset-groups/Withdrawals.tsx";
import { Services } from "../src/views/Services.tsx";
import { Withdrawals } from "../src/views/Withdrawals.tsx";
import { GROUP, json } from "./helpers.ts";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
// The made-up withdrawals below run out a week after this.
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const LATER = "2026-12-30T10:00:00.000Z";
const PROMISE = /shortly|automatically|You need to do nothing|being brought back|being sold|being unlocked|being checked|is checked again|appears here within/i;
const older = (over: Partial<Redemption> = {}): Redemption => ({
  requestId: "1", memberId: null, mine: true, state: "OPEN", reason: null, estimatedAtoms: "100000000", setAsideAtoms: "0", payoutAtoms: null,
  txHash: null, deadline: LATER, updatedAt: "2026-12-23T10:00:00.000Z", unwindFrom: null, ...over,
});
const newer = (over: Partial<AssetWithdrawalDto> = {}): AssetWithdrawalDto => ({
  requestId: "a".repeat(64), member: "C".repeat(56), mine: true, state: "OPEN", reason: null, sharesAtoms: "1000", minUsdcAtoms: "0", minXlmAtoms: "0",
  deadline: LATER, amounts: [{ asset: "USDC", status: "WAITING", atoms: "1" }], setAside: null, txHash: null, updatedAt: "2026-12-23T10:00:00.000Z", ...over,
});
const services = (withdrawals: string, group = withdrawals) => ({
  withdrawals, groupWithdrawals: group, otherChainPayments: "RUNNING", invoices: "RUNNING", tasks: "RUNNING", agent: "RUNNING", groupAgent: "RUNNING",
});
const health = (over: object = {}) => ({ status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" }, services: services("RUNNING"), feeAccount: "OK", ...over });

describe("the words while the service that pays is stopped", () => {
  const reasons = [null, "READY_TO_UNWIND", "READY_TO_PAY", "POOL_ILLIQUID", "CASH_HELD_FOR_OTHER_EXITS", "BELOW_MIN_OUT", "NOTHING_TO_PAY", "VAULT_UNPRICED",
    "READY_TO_SELL", "SALE_UNAVAILABLE", "SALE_UNKNOWN", "LAST_ATTEMPT_FAILED", "MEMBER_SIGNATURE_NEEDED", "SALE_SIGNATURE_NEEDED", "TRANSACTION_UNRESOLVED", "EXPIRED"] as const;

  it("says a ready withdrawal is not being paid, and that the money is not lost", () => {
    const view = withdrawalView(older({ reason: "READY_TO_PAY" }), NOW, true);
    expect([view.label, view.status, view.canCancel]).toEqual(["Ready", "pending", true]);
    expect(`${view.why} ${view.next}`).toContain("the service that pays is not running");
    expect(view.next).toContain("Your money is not lost.");
  });

  it.each(reasons)("promises nothing for %s", (reason) => {
    for (const setAsideAtoms of ["0", "4"]) {
      const view = withdrawalView(older({ reason: reason as Redemption["reason"], setAsideAtoms }), NOW, true);
      const words = `${view.why} ${view.next}`;
      expect(words).not.toMatch(PROMISE);
      expect(words).toContain("not running");
      expect(words).toContain("Your money is not lost.");
    }
  });

  it("changes no button, and nothing about one that is over", () => {
    for (const reason of reasons) {
      const [on, off] = [false, true].map((stopped) => withdrawalView(older({ reason: reason as Redemption["reason"] }), NOW, stopped));
      expect([off!.canCancel, off!.canAllow]).toEqual([on!.canCancel, on!.canAllow]);
    }
    expect(withdrawalView(older({ state: "PAID" }), NOW, true)).toEqual(withdrawalView(older({ state: "PAID" }), NOW));
  });

  it.each([null, "READY_TO_PAY", "MEMBER_UNWIND_NEEDED", "WAITING_FOR_LIQUIDITY", "BELOW_MINIMUM", "NOTHING_TO_PAY", "TRANSACTION_UNRESOLVED", "UNREADABLE"] as const)(
    "promises nothing for a group withdrawal waiting on %s", (reason) => {
      const { detail } = withdrawalState(newer({ reason }), NOW, true);
      expect(detail).not.toMatch(PROMISE);
      expect(detail).toContain("the service that pays is not running");
      expect(detail).toContain("Your money is not lost.");
    });
});

describe("the screens ask whether the service runs", () => {
  const stub = (answer: object, redemptions: Redemption[] = []) => vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    (url.endsWith("healthz") ? json(answer) : json({ redemptions }))));

  it("says so on the older groups' withdrawals", async () => {
    stub(health({ services: services("NOT_RUNNING", "RUNNING") }), [older({ reason: "READY_TO_PAY" })]);
    render(<Withdrawals groupId={GROUP} vault={null} loading={false} revision="" onChanged={() => {}} />);
    expect(await screen.findByText(/the service that pays is not running/)).toBeTruthy();
    expect(screen.queryByText(/paid to your account shortly/)).toBeNull();
  });

  it("says so on an asset group's withdrawals, from that group's own service", async () => {
    stub(health({ services: services("RUNNING", "NOT_RUNNING") }));
    render(<AssetWithdrawals where={{ groupId: GROUP, group: { mode: "MIXED" } } as never} list={[newer({ reason: "READY_TO_PAY" })]} balances={null} now={NOW} onChanged={() => {}} />);
    expect(await screen.findByText(/the service that pays is not running/)).toBeTruthy();
  });

  it("claims nothing is stopped when the server does not say so", async () => {
    stub(health({ services: undefined }), [older({ reason: "READY_TO_PAY" })]);
    render(<Withdrawals groupId={GROUP} vault={null} loading={false} revision="" onChanged={() => {}} />);
    expect(await screen.findByText(/paid to your account shortly/)).toBeTruthy();
  });
});

describe("the Services page", () => {
  it("calls a service available only if it worked lately", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("healthz")
      ? json(health({ services: services("NOT_RUNNING"), feeAccount: "LOW" }))
      : json({ capabilities: [{ capability: "vault", status: "ENABLED", working: false, lastWorkedAt: null }, { capability: "conversation", status: "ENABLED" }] }))));
    render(<Services />);
    expect(await screen.findByText("Not running", { selector: ".service-state *" })).toBeTruthy();
    expect(screen.getAllByText("Available")).toHaveLength(1);
    expect(screen.getByText("Paying withdrawals").parentElement!.textContent).toContain("Not running");
    expect(screen.getByText("Account that pays network fees").parentElement!.textContent).toContain("Running low");
    expect(screen.getByText("Degraded")).toBeTruthy();
  });
});
