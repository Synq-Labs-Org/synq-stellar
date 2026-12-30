// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Redemption, VaultView } from "@sync-stellar/schemas";
import { sharesFor, withdrawalView } from "../src/lib/withdrawals.ts";
import { Chat } from "../src/views/Chat.tsx";
import { Vault } from "../src/views/Vault.tsx";
import { WithdrawalRow, Withdrawals } from "../src/views/Withdrawals.tsx";
import { chatEventFor } from "./app-fixtures.ts";
import { GROUP, HASH, json, TX } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const request = (over: Partial<Redemption> = {}): Redemption => ({
  requestId: "1", memberId: null, mine: true, state: "OPEN", reason: null, estimatedAtoms: "100000000", setAsideAtoms: "0", payoutAtoms: null,
  txHash: null, deadline: "2026-12-30T10:00:00.000Z", updatedAt: "2026-12-23T10:00:00.000Z", unwindFrom: null, ...over,
});

describe("a withdrawal in words", () => {
  const cases: [Partial<Redemption>, string, boolean, boolean][] = [
    [{}, "Waiting", true, false],
    [{ reason: "POOL_ILLIQUID" }, "Waiting", true, false],
    [{ reason: "MEMBER_SIGNATURE_NEEDED" }, "Needs your permission", true, true],
    [{ reason: "READY_TO_PAY" }, "Ready", true, false],
    [{ reason: "SALE_SIGNATURE_NEEDED" }, "Needs your permission", true, true],
    [{ reason: "READY_TO_SELL" }, "Waiting", true, false],
    [{ reason: "SALE_UNAVAILABLE" }, "Waiting", true, false],
    [{ reason: "SALE_UNKNOWN" }, "Waiting", true, false],
    [{ reason: "SALE_UNAVAILABLE", setAsideAtoms: "40000000" }, "Partly available", true, false],
    [{ setAsideAtoms: "40000000" }, "Partly available", true, false],
    [{ reason: "LAST_ATTEMPT_FAILED" }, "Failed, will retry", true, false],
    [{ reason: "TRANSACTION_UNRESOLVED" }, "Checking", false, false],
    [{ deadline: "2026-12-23T09:00:00.000Z" }, "Expired", false, false],
    [{ state: "PAID", payoutAtoms: "99000000" }, "Paid", false, false],
    [{ state: "CANCELLED" }, "Cancelled", false, false],
    [{ state: "CLOSED" }, "Closed", false, false],
  ];
  it.each(cases)("%j reads %s", (over, label, canCancel, canAllow) => {
    expect(withdrawalView(request(over), NOW)).toMatchObject({ label, canCancel, canAllow });
  });

  it("says of a sale that the token is sold at the market price, and gives each waiting reason its own words", () => {
    const why = (reason: Redemption["reason"]) => Object.values(withdrawalView(request({ reason }), NOW)).join(" ");
    expect(why("SALE_SIGNATURE_NEEDED")).toMatch(/sold for USDC.*market price/);
    expect(why("SALE_SIGNATURE_NEEDED")).toContain("not fixed until you are paid");
    expect(why("READY_TO_SELL")).toMatch(/sold for USDC/);
    expect(why("SALE_UNAVAILABLE")).toContain("cannot be sold");
    expect(why("SALE_UNKNOWN")).toContain("could not be read");
    for (const reason of ["SALE_SIGNATURE_NEEDED", "READY_TO_SELL", "SALE_UNAVAILABLE", "SALE_UNKNOWN"] as const) {
      expect(why(reason)).not.toMatch(/set aside for earlier|lent out/);
    }
  });

  it("calls an amount an estimate until it is paid, and never before", () => {
    for (const [over, label] of cases) {
      const view = withdrawalView(request(over), NOW);
      if (view.amount.startsWith("About")) expect([label, view.amount.includes("estimate until paid")]).toEqual([label, true]);
      expect([label, view.amount.endsWith("paid") && view.status === "confirmed"]).toEqual([label, label === "Paid"]);
    }
  });

  it("uses no contract terms", () => {
    for (const [over] of cases) {
      const { container, unmount } = render(<WithdrawalRow redemption={request(over)} now={NOW} onAllow={() => {}} onCancel={() => {}} />);
      expect(container.textContent).not.toMatch(/shares|atoms|unwind|redeem|earmark|min_out/i);
      unmount();
    }
  });

  it("asks for all of the free share when the amount reaches it, and rounds down otherwise", () => {
    expect(sharesFor(1_000n, 500n, 2_000n, 1_000n)).toEqual({ shares: 500n, estimate: 1_000n });
    expect(sharesFor(999n, 500n, 2_000n, 1_000n)).toEqual({ shares: 499n, estimate: 998n });
    expect(sharesFor(1n, 500n, 2_000n, 1_000n)).toBeNull();
    expect(sharesFor(5n, 0n, 2_000n, 1_000n)).toBeNull();
  });
});

describe("money cards in chat", () => {
  const user = "44444444-4444-4444-8444-444444444444";
  it("shows a credit and a payment as cards, and a malformed one only as a plain line", () => {
    const events = [
      chatEventFor("1", { intentId: HASH, memberId: user, amountAtoms: "100000000", shares: "1", txHash: TX }, "SHARES_CREDITED"),
      chatEventFor("2", { requestId: "1", memberId: user, state: "SET_ASIDE", amountAtoms: "50000000" }, "REDEEM_STATE"),
      chatEventFor("3", { state: "PAID", amountAtoms: "lots" }, "REDEEM_STATE"),
    ];
    const names = vi.fn(() => "Ada");
    const { container } = render(<Chat groupId={GROUP} events={events} names={names} me="me" onPosted={() => {}} />);
    expect(container.querySelectorAll(".money-card")).toHaveLength(2);
    expect(screen.getByText("Ada added 10 USDC to the group.")).toBeTruthy();
    expect(screen.getByText("5 USDC is set aside for Ada. It is not paid yet.")).toBeTruthy();
    expect(screen.getByText("A withdrawal moved on")).toBeTruthy();
    expect(container.textContent).not.toContain("lots");
  });
});

describe("the withdrawal form", () => {
  const vault = (navAtoms: string | null, shares: string): VaultView => ({
    groupId: GROUP, quality: "OK", evidence: "TESTNET_READ", pending: [],
    confirmed: { navAtoms, totalShares: shares, myShares: shares, myLockedShares: "0", liquidAtoms: "0", reservedExitAtoms: "0", ledger: 1, observedAt: "2026-12-23T10:00:00.000Z" },
  });
  const shown = (view: VaultView) => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ redemptions: [] })));
    render(<Withdrawals groupId={GROUP} vault={view} loading={false} revision="0" onChanged={() => {}} />);
  };

  it("tells a member who has taken everything out that they have no share, not that the value is unreadable", () => {
    shown(vault("0", "0"));
    expect(screen.getByText("You have no share free to withdraw.")).toBeTruthy();
    expect(screen.queryByText(/cannot be read/)).toBeNull();
  });

  it("says it is reading, not that it failed, before the first answer", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<Vault groupId={GROUP} revision="0" />);
    expect(screen.queryByText(/cannot be read/)).toBeNull();
    expect(screen.getByText("Reading the value of your share.")).toBeTruthy();
  });

  it("still says the value cannot be read when it cannot", () => {
    shown(vault(null, "100"));
    expect(screen.getByText(/cannot be read right now/)).toBeTruthy();
  });
});
